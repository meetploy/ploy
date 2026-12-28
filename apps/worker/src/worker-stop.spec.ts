import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, test, vi } from "vitest";

import {
	countRequest,
	redisClient,
	REQUEST_COUNTER_OPEN_KEY,
} from "@meetploy/cache";
import { db } from "@meetploy/db";

import { startWorker, stopWorker } from "./worker.js";

/**
 * The worker waits 10 seconds for its jobs and is killed after 15, so this
 * leaves 3 of them.
 */
const LIMIT_MS = 12_000;

const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

const job = vi.hoisted(() => ({ running: false }));

// The only job never ends, so the worker waits for it as long as it ever does.
vi.mock("./jobs/registry.js", () => ({
	JOBS: [
		{
			name: "diagnostic-aggregation",
			intervalMs: 1000,
			lockKey: "endless-fixture",
		},
	],
	EDGE_TLS_JOBS: [],
	executeJob: async () => {
		job.running = true;
		await new Promise(() => undefined);
	},
}));

const stops = vi.hoisted(() => ({
	diagnostics: 0,
	diagnosticsDone: 0,
	aiUsage: 0,
}));

// A slow database holds up the messages in progress for as long as they may take.
vi.mock("./diagnostics.js", () => ({
	startDiagnostics: async () => undefined,
	stopDiagnosticMessages: async () => {
		stops.diagnostics = performance.now();
		await new Promise((resolve) => {
			setTimeout(resolve, 8000);
		});
		stops.diagnosticsDone = performance.now();
	},
	stopDiagnostics: async () => undefined,
}));

vi.mock("./processors/ai-usage-queue-processor.js", () => ({
	startAIUsageQueueProcessor: () => undefined,
	stopAIUsageQueueProcessor: async () => {
		stops.aiUsage = performance.now();
	},
}));

/** The worker closes its own connection when it stops. */
const clear = async () => {
	const redis = redisClient.duplicate();
	const keys = await redis.keys("request_counters:*");
	if (keys.length > 0) {
		await redis.del(keys);
	}
	redis.disconnect();
};

beforeAll(clear);

afterAll(async () => {
	await clear();
	await database.drop();
});

const count = async () => {
	await countRequest({
		deploymentId: randomUUID(),
		organizationId: randomUUID(),
		kind: "request",
		startedAt: new Date(),
		statusCode: 200,
	});
};

test("drains while a job hangs, not after it, and stops within its grace period", async () => {
	void startWorker();
	await vi.waitFor(() => expect(job.running).toBe(true), { timeout: 10_000 });
	await count();
	const start = performance.now();
	const stopped = stopWorker().then(() => performance.now() - start);
	await vi.waitFor(
		async () =>
			expect(await db.query.requestCounterBatch.findMany()).toHaveLength(1),
		{ timeout: 5000 },
	);

	// Requests still come in, and from now on Postgres holds up every drain.
	await new Promise((done) =>
		setTimeout(done, 8500 - (performance.now() - start)),
	);
	const release = await database.holdLock(1819242088);
	try {
		await count();
		const duration = await stopped;
		expect(duration).toBeGreaterThan(9000);
		expect(duration).toBeLessThan(LIMIT_MS);
		// Both stop with the jobs, and neither waits for the other.
		expect(stops.diagnostics - start).toBeLessThan(1000);
		expect(stops.aiUsage - start).toBeLessThan(1000);
		expect(stops.diagnosticsDone).toBeGreaterThan(stops.aiUsage);
	} finally {
		await release();
	}
	// The next worker stores what came in since.
	const redis = redisClient.duplicate();
	expect(await redis.exists(REQUEST_COUNTER_OPEN_KEY)).toBe(1);
	redis.disconnect();
}, 40_000);
