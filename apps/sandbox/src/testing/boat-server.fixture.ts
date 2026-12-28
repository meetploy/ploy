import { createServer } from "node:http";

import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

/** In every refusal and failure of the server; must reach no caller. */
export const PROVIDER_TEXT = "MARKED-PROVIDER-TEXT";

export interface FakeMachine {
	id: string;
	name: string;
	state: string;
	createdAt: number;
	/** API key that created it, for a key that may delete only its own. */
	key: string;
}
interface Answer {
	status: number;
	code?: string;
}

/**
 * Boat over HTTP, for the real client. The API key decides what may be deleted:
 * "full" everything, "own" what it created, any other key nothing.
 */
export async function startBoatServer() {
	const machines = new Map<string, FakeMachine>();
	const requests: { method: string; path: string; key: string }[] = [];
	const behaviour = {
		refusal: "api_key_action_forbidden",
		/** Answers instead of the usual one; "hang": none at all. */
		deleteAnswer: undefined as Answer | "hang" | undefined,
		stopAnswer: undefined as Answer | undefined,
		createdState: "ready",
	};
	const respond = async (
		request: IncomingMessage,
	): Promise<{ status: number; body: unknown } | "hang"> => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) {
			chunks.push(chunk as Buffer);
		}
		const text = Buffer.concat(chunks).toString();
		const body = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
		const method = request.method ?? "";
		const { pathname } = new URL(request.url ?? "", "http://boat");
		const key = (request.headers.authorization ?? "").replace("Bearer ", "");
		requests.push({ method, path: pathname, key });
		const ok = (value: object, status = 200) => ({
			status,
			body: { ok: true, ...value },
		});
		const fail = ({ status, code }: Answer) => ({
			status,
			body: { code, message: PROVIDER_TEXT },
		});
		const [, resource, id, action] = pathname.split("/");
		if (resource !== "sandboxes") {
			return ok({ operation: { id: "operation", status: "completed" } });
		}
		const view = (machine: FakeMachine) => ({
			...machine,
			createdAt: new Date(machine.createdAt).toISOString(),
		});
		if (!id && method === "POST") {
			const machine: FakeMachine = {
				id: `bx_created${String(machines.size + 1)}`,
				name: String(body.name),
				state: behaviour.createdState,
				createdAt: Date.now(),
				key,
			};
			machines.set(machine.id, machine);
			return ok({ sandbox: view(machine) });
		}
		if (!id) {
			return ok({
				sandboxes: [...machines.values()].map(view),
				pageInfo: { nextCursor: null, hasMore: false, limit: 100 },
			});
		}
		const machine = machines.get(id);
		if (method === "DELETE") {
			if (behaviour.deleteAnswer === "hang") {
				return "hang";
			}
			if (behaviour.deleteAnswer) {
				return fail(behaviour.deleteAnswer);
			}
			if (!machine) {
				return fail({ status: 404, code: "not_found" });
			}
			if (key !== "full" && !(key === "own" && machine.key === key)) {
				return fail({ status: 403, code: behaviour.refusal });
			}
			machines.delete(id);
			return ok({ operation: { id: "operation", status: "pending" } }, 202);
		}
		if (!machine) {
			return fail({ status: 404, code: "not_found" });
		}
		if (action === "stop") {
			if (behaviour.stopAnswer) {
				return fail(behaviour.stopAnswer);
			}
			machine.state = "archived";
		}
		if (action === "commands") {
			return ok({
				type: "command.finished",
				detached: false,
				success: true,
				stdout: "",
				stderr: "",
				exitCode: 0,
				timedOut: false,
			});
		}
		if (action === "files") {
			const encoding = body.encoding === "base64" ? "base64" : "utf8";
			return ok({
				success: true,
				type: "file.written",
				path: body.path,
				encoding,
				size: Buffer.byteLength(String(body.content), encoding),
			});
		}
		return ok({ sandbox: view(machine) });
	};
	const server = createServer((request, response) => {
		void respond(request).then((answer) => {
			if (answer !== "hang") {
				response.writeHead(answer.status, {
					"Content-Type": "application/json",
				});
				response.end(JSON.stringify(answer.body));
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
		machines,
		requests,
		behaviour,
		reset: () => {
			machines.clear();
			requests.length = 0;
			behaviour.refusal = "api_key_action_forbidden";
			behaviour.deleteAnswer = undefined;
			behaviour.stopAnswer = undefined;
			behaviour.createdState = "ready";
		},
		close: async () => {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
