import { randomUUID } from "node:crypto";

import { Redis } from "ioredis";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { purgeNextjsCacheKeys } from "./nextjs-cache-purge.js";
import {
	GLOBAL_BYTES_KEY,
	GLOBAL_STALE_KEY,
	PROJECTS_KEY,
	projectAccountingKeys,
} from "./routes/nextjs-cache-scripts.js";
import { markNextjsCacheGloballyStale } from "./routes/nextjs-cache.js";
import {
	createApp,
	createTestRedis,
	PROJECT_A,
	PROJECT_B,
	REDIS_HOST,
	REDIS_PORT,
	resetTestDb,
	scopeA,
	scopeB,
	testLimits,
} from "./routes/nextjs-cache.test-helpers.js";
import { parsePurgeArgs } from "./scripts/nextjs-cache-purge.js";

const redis = createTestRedis();
const platform = new Redis({
	host: REDIS_HOST,
	port: REDIS_PORT,
	password: process.env.REDIS_PASSWORD,
	db: 0,
	maxRetriesPerRequest: 1,
});

afterAll(() => {
	redis.disconnect();
	platform.disconnect();
});

describe("purgeNextjsCacheKeys against Redis", () => {
	const run = randomUUID();
	const outside = [`stream:${run}`, `isrx-${run}`, `cache:isr:${run}`];

	beforeEach(async () => {
		await resetTestDb(redis);
		const { call } = createApp(redis);
		for (const scope of [scopeA, scopeB]) {
			await call(scope, "set", { key: "/a", value: "x".repeat(200) });
			await call(scope, "set", { key: "/b", value: "y".repeat(200) });
			await call(scope, "tags/revalidate", { tags: ["prices"] });
			await call(scope, "lock", { url: "/a" });
		}
		await markNextjsCacheGloballyStale(redis, undefined, testLimits());
		for (const key of outside) {
			await redis.set(key, "keep", "EX", 300);
		}
	});

	it("counts every ISR key in a dry run and deletes nothing", async () => {
		const before = await redis.dbsize();
		const result = await purgeNextjsCacheKeys(redis, {
			dryRun: true,
			batchSize: 3,
		});
		expect(result.dryRun).toBe(true);
		expect(result.unlinked).toBe(0);
		expect(result.matched).toBe(before - outside.length);
		expect(await redis.dbsize()).toBe(before);
	});

	it("unlinks every ISR key, accounting keys included, and nothing else", async () => {
		const accounting = [
			GLOBAL_BYTES_KEY,
			GLOBAL_STALE_KEY,
			PROJECTS_KEY,
			...Object.values(projectAccountingKeys(PROJECT_A)),
			...Object.values(projectAccountingKeys(PROJECT_B)),
		];
		expect(await redis.exists(GLOBAL_BYTES_KEY, PROJECTS_KEY)).toBe(2);
		const before = await redis.dbsize();

		const result = await purgeNextjsCacheKeys(redis, {
			dryRun: false,
			batchSize: 3,
			pauseMs: 1,
		});
		expect(result.matched).toBe(before - outside.length);
		expect(result.unlinked).toBe(result.matched);
		expect(await redis.keys("isr:*")).toEqual([]);
		expect(await redis.exists(...accounting)).toBe(0);
		expect((await redis.keys("*")).sort()).toEqual([...outside].sort());
	});

	it("refuses DB 0 and leaves it untouched", async () => {
		const sentinel = `isr:{purge-spec-${run}}:e:sentinel`;
		await platform.set(sentinel, "platform", "EX", 60);
		try {
			await expect(
				purgeNextjsCacheKeys(platform, { dryRun: false }),
			).rejects.toThrow("Refusing to purge: NEXTJS_CACHE_REDIS_DB=0");
			expect(await platform.get(sentinel)).toBe("platform");
		} finally {
			await platform.del(sentinel);
		}
	});
});

describe("parsePurgeArgs", () => {
	it("is a dry run unless --execute is given", () => {
		expect(parsePurgeArgs([])).toEqual({
			dryRun: true,
			batchSize: 500,
			pauseMs: 10,
		});
		expect(parsePurgeArgs(["--execute", "--batch=50", "--pause-ms=0"])).toEqual(
			{ dryRun: false, batchSize: 50, pauseMs: 0 },
		);
		expect(parsePurgeArgs(["--execute", "--dry-run"]).dryRun).toBe(true);
		expect(() => parsePurgeArgs(["--db=0"])).toThrow("Unknown argument");
		expect(() => parsePurgeArgs(["--batch=x"])).toThrow("--batch");
	});
});
