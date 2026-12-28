import { createServer, type Server } from "node:http";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { SandboxManager } from "@meetploy/sandbox-core";

import {
	BoatRuntime,
	createBoatApi,
	PROVISION_TIMEOUT_MS,
} from "./boat-runtime.js";

import type { SandboxRecord, SandboxStore } from "@meetploy/sandbox-core";
import type { AddressInfo } from "node:net";

const MINUTE = 60_000;
const scope = {
	organizationId: "org",
	projectId: "project",
	externalId: "ploy-build:project:branch",
	bindingName: "__ploy_build",
};

interface Machine {
	id: string;
	name: string;
	key: string;
	createdAt: number;
}

let server: Server | undefined;

beforeEach(() => {
	const timeout = AbortSignal.timeout.bind(AbortSignal);
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
		timeout(ms === PROVISION_TIMEOUT_MS ? 200 : ms),
	);
});

afterEach(async () => {
	vi.restoreAllMocks();
	if (server) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server!.close(() => resolve()));
		server = undefined;
	}
});

type CreateAnswer = "ok" | "unanswered" | "in_progress" | "refused";

/** The real manager, runtime and SDK against an HTTP stand-in for Boat. */
async function fixture(...answers: CreateAnswer[]) {
	const machines: Machine[] = [];
	const deleted: string[] = [];
	let creates = 0;
	server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const send = (body: object, status = 200) => {
				response.writeHead(status, { "Content-Type": "application/json" });
				response.end(JSON.stringify(body));
			};
			const { pathname } = new URL(request.url!, "http://boat");
			const [, resource, id] = pathname.split("/");
			if (resource === "deletion-operations" || resource === "operations") {
				send({ ok: true, operation: { id: "op", status: "completed" } });
				return;
			}
			if (request.method === "POST" && !id) {
				creates++;
				const answer = answers.shift() ?? "ok";
				if (answer === "refused") {
					send({ code: "rate_limited" }, 429);
					return;
				}
				if (answer === "in_progress") {
					send({ code: "idempotency_in_progress" }, 409);
					return;
				}
				const key = String(request.headers["idempotency-key"]);
				const { name } = JSON.parse(Buffer.concat(chunks).toString()) as {
					name: string;
				};
				let machine = machines.find((known) => known.key === key);
				if (!machine) {
					machine = {
						id: `bx_machine${String(machines.length + 1)}`,
						name,
						key,
						createdAt: Date.now(),
					};
					machines.push(machine);
				}
				if (answer === "ok") {
					send({ ok: true, sandbox: { ...machine, state: "ready" } });
				}
				return;
			}
			if (request.method === "GET" && !id) {
				send({
					ok: true,
					sandboxes: [...machines].reverse().map((machine) => ({
						...machine,
						state: "ready",
						createdAt: new Date(machine.createdAt).toISOString(),
					})),
					pageInfo: { nextCursor: null, hasMore: false, limit: 100 },
				});
				return;
			}
			if (request.method === "DELETE") {
				deleted.push(id);
				machines.splice(
					machines.findIndex((machine) => machine.id === id),
					1,
				);
				send({ ok: true, operation: { id: "op", status: "completed" } }, 202);
				return;
			}
			send({ ok: true, sandbox: { id, state: "ready" } });
		});
	});
	await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	let row: SandboxRecord | null = null;
	const store: SandboxStore = {
		find: async () => row,
		create: async (_scope, init) => {
			row = {
				...init,
				id: "record",
				externalId: scope.externalId,
				containerId: null,
				status: "provisioning",
				lastActiveAt: new Date(),
			};
			return row;
		},
		update: async (_id, patch) => {
			row = { ...row!, ...patch };
			return row;
		},
		touch: async () => {},
	};
	const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
	const manager = new SandboxManager({
		store,
		runtime: new BoatRuntime({
			api: createBoatApi({
				apiKey: "synthetic-test-key",
				basePath: `http://127.0.0.1:${String(port)}`,
			}),
			logger,
		}),
		prepareLaunch: async () => ({ env: {} }),
		logger,
	});
	return {
		manager,
		machines,
		deleted,
		creates: () => creates,
		row: () => row!,
		/** Moves the open creation, and what it produced, into the past. */
		age: (ms: number, named = true) => {
			const attempt = row!.creationAttempt!;
			attempt.createdAt -= ms;
			if (!named) {
				delete attempt.named;
			}
			for (const machine of machines) {
				machine.createdAt -= ms;
			}
		},
	};
}

// Regression: a create Boat did not answer left a note that no later build of
// the branch could get past, because each one deletes the sandbox first.
describe("a build after an unanswered creation", () => {
	test("adopts the machine Boat created, which carries its name", async () => {
		const f = await fixture("unanswered");
		await expect(f.manager.launch(scope)).rejects.toThrow();
		expect(f.machines).toMatchObject([{ name: "ploy-sbx-record" }]);
		await expect(f.manager.destroy(scope)).rejects.toMatchObject({
			name: "SandboxCreationPendingError",
		});
		await expect(f.manager.launch(scope)).resolves.toMatchObject({
			status: "running",
		});
		expect(f.row().containerId).toBe("bx_machine1");
		expect(f.machines).toHaveLength(1);
	});

	test("waits while Boat is still creating it", async () => {
		const f = await fixture("unanswered", "in_progress");
		await expect(f.manager.launch(scope)).rejects.toThrow();
		await expect(f.manager.launch(scope)).resolves.toMatchObject({
			status: "running",
		});
		expect(f.creates()).toBe(3);
		expect(f.machines).toHaveLength(1);
	});

	test.each(["destroy", "launch"] as const)(
		"gives the creation up on %s once it can't be repeated",
		async (first) => {
			const f = await fixture("unanswered");
			await expect(f.manager.launch(scope)).rejects.toThrow();
			f.age(11 * MINUTE);
			if (first === "destroy") {
				await expect(f.manager.destroy(scope)).resolves.toBe(true);
			}
			await expect(f.manager.launch(scope)).resolves.toMatchObject({
				status: "running",
			});
			expect(f.deleted).toEqual(["bx_machine1"]);
			expect(f.machines).toHaveLength(1);
			expect(f.row().containerId).toBe(f.machines[0].id);
		},
	);

	test("starts over at once after Boat refused the creation", async () => {
		const f = await fixture("refused");
		await expect(f.manager.launch(scope)).rejects.toThrow();
		expect(f.row().creationAttempt).toBeNull();
		await expect(f.manager.destroy(scope)).resolves.toBe(true);
		await expect(f.manager.launch(scope)).resolves.toMatchObject({
			status: "running",
		});
	});

	test("keeps the note when only the repeated creation is refused", async () => {
		const f = await fixture("unanswered", "refused");
		await expect(f.manager.launch(scope)).rejects.toThrow();
		await expect(f.manager.launch(scope)).rejects.toThrow();
		expect(f.row().creationAttempt).toMatchObject({ allocatedHandle: null });
		await expect(f.manager.launch(scope)).resolves.toMatchObject({
			status: "running",
		});
		expect(f.machines).toHaveLength(1);
	});

	test("frees a branch blocked before machines were named, after a day", async () => {
		const f = await fixture("unanswered");
		await expect(f.manager.launch(scope)).rejects.toThrow();
		f.age(11 * MINUTE, false);
		await expect(f.manager.destroy(scope)).rejects.toThrow(
			"creation outcome is unknown",
		);
		f.age(24 * 60 * MINUTE, false);
		await expect(f.manager.destroy(scope)).resolves.toBe(true);
	});

	test("never gives up a customer sandbox's creation", async () => {
		const customer = { ...scope, externalId: "customer-sandbox" };
		const f = await fixture("unanswered");
		await expect(f.manager.launch(customer)).rejects.toThrow();
		f.age(25 * 60 * MINUTE);
		await expect(f.manager.destroy(customer)).rejects.toThrow(
			"creation outcome is unknown",
		);
		expect(f.deleted).toEqual([]);
	});
});
