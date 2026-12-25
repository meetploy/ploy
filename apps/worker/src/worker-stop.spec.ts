import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, test, vi } from "vitest";

import {
	countRequest,
	redisClient,
	REQUEST_COUNTER_PENDING_KEY,
} from "@meetploy/cache";

import { startWorker, stopWorker } from "./worker.js";

/**
 * The worker waits 10 seconds for its jobs and is killed after 15, so this
 * leaves the other processors 3 of them.
 */
const LIMIT_MS = 12_000;

const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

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
	executeJob: async () => await new Promise(() => undefined),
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

test("stops within its grace period while a job and the last drain hang", async () => {
	void startWorker();
	const release = await database.holdLock(1819242088);
	try {
		await countRequest({
			deploymentId: randomUUID(),
			organizationId: randomUUID(),
			kind: "request",
			startedAt: new Date(),
			statusCode: 200,
		});
		const start = performance.now();
		const stopped = stopWorker().then(() => performance.now() - start);
		// What cannot be stored waits in Redis for the next worker.
		await vi.waitFor(
			async () =>
				expect(await redisClient.scard(REQUEST_COUNTER_PENDING_KEY)).toBe(1),
			{ timeout: 5000 },
		);
		const duration = await stopped;
		expect(duration).toBeGreaterThan(9000);
		expect(duration).toBeLessThan(LIMIT_MS);
	} finally {
		await release();
	}
}, 40_000);
