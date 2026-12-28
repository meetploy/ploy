import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:net";

import { afterAll, beforeAll, expect, test, vi } from "vitest";

import { db, inArray, pool, tables } from "@meetploy/db";

import { startDiagnostics, stopDiagnostics } from "./diagnostics.js";

import type { AddressInfo } from "node:net";

const pubsub = vi.hoisted(() => ({
	subscription: undefined as EventEmitter | undefined,
}));

vi.mock("@google-cloud/pubsub", () => ({
	PubSub: class {
		public subscription() {
			return pubsub.subscription;
		}
		public async close() {}
	},
}));

const requestIds = Array.from({ length: 31 }, () => randomUUID());

function accessLog(requestId: string): Buffer {
	return Buffer.from(
		JSON.stringify({
			timestamp: new Date().toISOString(),
			insertId: requestId,
			logName: "stdout",
			resource: {
				type: "k8s_container",
				labels: {
					project_id: "fixture",
					namespace_name: "default",
					container_name: "caddy",
				},
			},
			labels: { "k8s-pod/app": "ploy-proxy" },
			jsonPayload: {
				logger: "http.log.access.log0",
				request_id: requestId,
				status: 500,
				response_source: "application",
			},
		}),
	);
}

async function freePort(): Promise<number> {
	const server = createServer().listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	server.close();
	await once(server, "close");
	return port;
}

beforeAll(async () => {
	pubsub.subscription = Object.assign(new EventEmitter(), {
		close: async () => undefined,
	});
	vi.stubEnv("PLOY_DIAGNOSTICS_ENABLED", "true");
	vi.stubEnv("PLOY_DIAGNOSTICS_SUBSCRIPTION", "fixture");
	vi.stubEnv("PLOY_DIAGNOSTICS_LISTEN_PORT", String(await freePort()));
	vi.stubEnv("GOOGLE_CLOUD_PROJECT", "fixture");
	await startDiagnostics();
});

afterAll(async () => {
	await stopDiagnostics();
	await db
		.delete(tables.requestDiagnosticEvent)
		.where(inArray(tables.requestDiagnosticEvent.requestId, requestIds));
	await db
		.delete(tables.requestDiagnostic)
		.where(inArray(tables.requestDiagnostic.requestId, requestIds));
	vi.unstubAllEnvs();
});

test("a burst of messages leaves database connections for everyone else", async () => {
	const acked: string[] = [];
	const nack = vi.fn();
	let mostWaiting = 0;
	let mostInUse = 0;
	const watch = setInterval(() => {
		mostWaiting = Math.max(mostWaiting, pool.waitingCount);
		mostInUse = Math.max(mostInUse, pool.totalCount - pool.idleCount);
	}, 1);
	try {
		for (const requestId of requestIds) {
			pubsub.subscription?.emit("message", {
				id: requestId,
				data: accessLog(requestId),
				ack: () => acked.push(requestId),
				nack,
			});
		}
		await vi.waitFor(() => expect(acked).toHaveLength(31), 20_000);
	} finally {
		clearInterval(watch);
	}

	expect(mostWaiting).toBe(0);
	expect(mostInUse).toBeGreaterThan(1);
	expect(mostInUse).toBeLessThanOrEqual(3);
	expect(nack).not.toHaveBeenCalled();
	const stored = await db.query.requestDiagnostic.findMany({
		where: { requestId: { in: requestIds } },
		columns: { requestId: true },
	});
	expect(stored).toHaveLength(31);
});
