import { createServer, type Server } from "node:http";

import { afterEach, describe, expect, test, vi } from "vitest";

import { SandboxManager, type SandboxRecord } from "@meetploy/sandbox-core";

import { BoatRuntime } from "./boat-runtime.js";

import type { AddressInfo } from "node:net";

const MACHINE = "bx_secretxd";
const scope = {
	organizationId: "org",
	projectId: "project",
	bindingName: "SANDBOX",
	externalId: "task",
};
const servers: Server[] = [];
afterEach(async () => {
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

/**
 * The real manager and Boat client; a local server stands in for Boat. `stop`
 * answers the stop with a status and moves the machine to the state it returns.
 */
async function boat(stop: (state: string) => { status: number; next: string }) {
	const requests: string[] = [];
	let state = "ready";
	const server = createServer((request, response) => {
		let sent = "";
		request.on("data", (part: Buffer) => (sent += part.toString()));
		request.on("end", () => {
			requests.push(`${request.method!} ${request.url!} ${sent}`.trim());
			let status = 200;
			if (request.method === "POST") {
				const answer = stop(state);
				status = answer.status;
				state = answer.next;
			}
			response.writeHead(status, { "Content-Type": "application/json" });
			response.end(
				JSON.stringify(
					status === 200
						? {
								ok: true,
								type: "sandbox.info",
								sandbox: { id: MACHINE, state },
							}
						: { ok: false, error: { code: "stop_failed", message: "private" } },
				),
			);
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
	let record: SandboxRecord = {
		id: "record",
		externalId: "task",
		containerId: MACHINE,
		status: "running",
		volumeName: "volume",
		image: "image",
		lastActiveAt: new Date(0),
	};
	const never = async () => {
		throw new Error("a stop must not write this");
	};
	const manager = new SandboxManager({
		runtime: new BoatRuntime({
			apiKey: "synthetic-test-key",
			basePath: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
			logger,
		}),
		logger,
		prepareLaunch: async () => ({ env: {} }),
		store: {
			find: async () => record,
			create: never,
			update: never,
			touch: never,
			runs: {
				touch: never,
				moveStatus: async (_id, from, to) => {
					if (record.status !== from) {
						return false;
					}
					record = { ...record, status: to };
					return true;
				},
			},
		},
	});
	const { run } = await manager.inspect(scope, { run: true });
	return {
		logger,
		requests,
		stop: () => manager.stopRun(scope, run!),
		status: () => record.status,
		archived: () => (state = "archived"),
		inspect: () => manager.inspect(scope),
		posts: () => requests.filter((request) => !request.startsWith("GET ")),
	};
}

describe("stop({ run }) of a Boat machine", () => {
	test("one stop that keeps the disk, never a deletion or a forced one", async () => {
		const machine = await boat(() => ({ status: 200, next: "archiving" }));
		expect(await machine.stop()).toEqual({ outcome: "accepted" });
		expect(await machine.inspect()).toMatchObject({
			state: "transitioning",
			knownStopped: false,
		});
		expect(await machine.stop()).toEqual({ outcome: "accepted" });
		machine.archived();
		expect(await machine.inspect()).toMatchObject({
			state: "stopped",
			knownStopped: true,
		});
		expect(await machine.stop()).toEqual({ outcome: "already_stopped" });
		expect(machine.posts()).toEqual([`POST /sandboxes/${MACHINE}/stop`]);
		expect(machine.requests.join()).not.toMatch(/force|DELETE/);
	});

	test("Boat cannot save the disk and refuses: unclear, and it keeps running", async () => {
		const machine = await boat((state) => ({ status: 400, next: state }));
		expect(await machine.stop()).toEqual({ outcome: "unclear" });
		expect(machine.status()).toBe("running");
		expect(machine.posts()).toEqual([`POST /sandboxes/${MACHINE}/stop`]);
		expect(JSON.stringify(machine.logger.warn.mock.calls)).not.toMatch(
			/private|bx_/,
		);
	});
});
