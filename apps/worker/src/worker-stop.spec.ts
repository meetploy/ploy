import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, test, vi } from "vitest";

import {
	countRequest,
	redisClient,
	REQUEST_COUNTER_OPEN_KEY,
} from "@meetploy/cache";
import { db, sql } from "@meetploy/db";

import { startWorker, stopWorker } from "./worker.js";

/** `terminationGracePeriodSeconds` of the worker, after which it is killed. */
const GRACE_PERIOD_MS = 15_000;

await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	const database = await createThrowawayDatabase();
	Object.assign(globalThis, { dropDatabase: database.drop });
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

const clear = async () => {
	const keys = await redisClient.keys("request_counters:*");
	if (keys.length > 0) {
		await redisClient.del(keys);
	}
};

beforeAll(clear);

afterAll(async () => {
	await (
		globalThis as unknown as { dropDatabase: () => Promise<void> }
	).dropDatabase();
});

test("stops within its grace period while a job and the last drain hang", async () => {
	void startWorker();
	const held = db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(1819242088)`);
		await countRequest({
			deploymentId: randomUUID(),
			organizationId: randomUUID(),
			kind: "request",
			startedAt: new Date(),
			statusCode: 200,
		});
		await new Promise((done) => setTimeout(done, 2000));
		// Not awaited, because it waits for this connection in the end.
		const start = performance.now();
		const stopped = stopWorker().then(() => performance.now() - start);
		await new Promise((done) => setTimeout(done, 9000));
		const pending = await redisClient.smembers("request_counters:pending");
		expect(await redisClient.exists(REQUEST_COUNTER_OPEN_KEY)).toBe(0);
		expect(pending).toHaveLength(1);
		return { stopped };
	});
	const { stopped } = await held;
	const duration = await stopped;
	expect(duration).toBeGreaterThan(9000);
	expect(duration).toBeLessThan(GRACE_PERIOD_MS - 2000);
}, 40_000);
