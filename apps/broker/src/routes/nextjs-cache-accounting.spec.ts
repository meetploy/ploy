// Measures the ISR cache's byte accounting against real Redis memory: the
// counters must never under-count what the keys really use, and must not
// over-count by more than about 1.5× on the production layout (Redis 7.2, the
// Memorystore version). Uses `INFO memory` deltas (the allocator's view,
// including dict and expiry entries) and the sum of `MEMORY USAGE` over every
// key the cache created, accounting keys included.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { parseRedisMemoryInfo } from "./nextjs-cache-guards.js";
import { GLOBAL_BYTES_KEY } from "./nextjs-cache-scripts.js";
import {
	createNextjsCacheStore,
	type NextjsCacheScope,
} from "./nextjs-cache.js";
import {
	createTestRedis,
	ORG,
	resetTestDb,
	testLimits,
} from "./nextjs-cache.test-helpers.js";

const redis = createTestRedis();
const DICT_SLACK_PER_KEY = 40;

/**
 * The production bound (1.5×) for Redis before 8.2. From 8.2 Redis stores
 * keys more compactly (CI runs the newest 8.x), so the same charges, which
 * must never under-count on 7.2, over-count there by up to ~2×: the safe
 * direction, bounded at 2.5×.
 */
function maxOvercount(version: string): number {
	const [major = 0, minor = 0] = version.split(".").map(Number);
	return major < 8 || (major === 8 && minor < 2) ? 1.5 : 2.5;
}

// Shortid-shaped (Base62, 22 characters) like real project and deployment ids.
const PROJECTS = [
	"Bq9xK2mPz7LcR4tYw1VnHs",
	"Xr3pQ8vLm2NcT6yWb5ZkJd",
	"Hc7nV1sKq4XbM9pRt2WyLf",
];
const DEPLOYMENT = "Dp4kT9wXm2QvB7nLc1RzYs";

interface Snapshot {
	used: number;
	keys: number;
	keyCount: number;
	counted: number;
}

// used_memory minus client buffers: a large argument leaves a query buffer
// behind for a while, which is the test client's memory, not the cache's.
async function sampleUsedMemory(): Promise<number> {
	const text = await redis.info("memory");
	const clients = /^mem_clients_normal:(\d+)\r?$/m.exec(text);
	return (
		(parseRedisMemoryInfo(text)?.usedMemory ?? 0) -
		(clients ? Number(clients[1]) : 0)
	);
}

// From Redis 7.4 on, used_memory includes the heap of the Lua VM (7.2 allocates
// it outside the counted allocator). The write scripts leave copies of the
// values there until Lua's incremental collector runs, and the larger the live
// heap (every cached script adds to it), the more may pile up. That is not
// cache data, so collect it before measuring. One pass only halves Lua's
// string table, so repeat until the heap stops shrinking.
const COLLECT_LUA_GARBAGE = `
local size
repeat
  size = collectgarbage('count')
  collectgarbage('collect')
until collectgarbage('count') >= size
return 1
`;

// Redis 8 releases some memory in the background after a burst of writes, so
// wait until used_memory holds still before reading it.
async function usedMemory(): Promise<number> {
	await redis.eval(COLLECT_LUA_GARBAGE, 0);
	let last = await sampleUsedMemory();
	for (let stable = 0, step = 0; stable < 3 && step < 50; step++) {
		await new Promise((resolve) => setTimeout(resolve, 100));
		const next = await sampleUsedMemory();
		stable = Math.abs(next - last) < 4096 ? stable + 1 : 0;
		last = next;
	}
	return last;
}

async function snapshot(): Promise<Snapshot> {
	let keys = 0;
	let cursor = "0";
	do {
		const [next, batch] = await redis.scan(cursor, "COUNT", 1000);
		cursor = next;
		const pipeline = redis.pipeline();
		for (const key of batch) {
			pipeline.call("MEMORY", "USAGE", key, "SAMPLES", "0");
		}
		for (const [, usage] of (await pipeline.exec()) ?? []) {
			keys += Number(usage) || 0;
		}
	} while (cursor !== "0");
	return {
		used: await usedMemory(),
		keys,
		keyCount: await redis.dbsize(),
		counted: Number(await redis.get(GLOBAL_BYTES_KEY)) || 0,
	};
}

async function inBatches<T>(
	items: T[],
	size: number,
	run: (item: T) => Promise<unknown>,
): Promise<void> {
	for (let index = 0; index < items.length; index += size) {
		await Promise.all(items.slice(index, index + size).map(run));
	}
}

function scopeOf(projectId: string): NextjsCacheScope {
	return { organizationId: ORG, projectId, deploymentId: DEPLOYMENT };
}

/** Runs a write phase and returns counted / real for both measures. */
async function measure(label: string, phase: () => Promise<void>) {
	const before = await snapshot();
	await phase();
	const after = await snapshot();
	const counted = after.counted - before.counted;
	const used = after.used - before.used;
	const keys = after.keys - before.keys;
	const ratios = {
		label,
		counted,
		usedMemory: used,
		memoryUsage: keys,
		keysAdded: after.keyCount - before.keyCount,
		countedPerUsedMemory: Number((counted / used).toFixed(3)),
		countedPerMemoryUsage: Number((counted / keys).toFixed(3)),
	};
	console.info("nextjs-cache accounting", JSON.stringify(ratios));
	return ratios;
}

beforeAll(async () => {
	await redis.ping();
});

beforeEach(async () => {
	await resetTestDb(redis);
});

afterAll(() => {
	redis.disconnect();
});

describe("byte accounting against real Redis memory", () => {
	it("never under-counts and over-counts at most 1.5× for many entries and max-length tags", async () => {
		const limits = testLimits();
		const store = createNextjsCacheStore(redis, limits);
		const results = [];

		results.push(
			await measure("10,000 small entries × 3 projects", async () => {
				for (const projectId of PROJECTS) {
					const keys = Array.from({ length: 10_000 }, (_, i) => `/p/${i}`);
					await inBatches(keys, 500, async (key) => {
						const result = await store.set(
							scopeOf(projectId),
							"cache",
							key,
							JSON.stringify({
								value: { type: "app", html: `<p>${key}</p>` },
								lastModified: 1_700_000_000_000,
							}),
							60,
						);
						expect(result.stored).toBe(true);
					});
				}
			}),
		);

		results.push(
			await measure("10,000 max-length tags × 3 projects", async () => {
				for (const projectId of PROJECTS) {
					const tags = Array.from({ length: 10_000 }, (_, i) =>
						`${i}-`.padEnd(limits.maxTagLength, "t"),
					);
					for (let index = 0; index < tags.length; index += 500) {
						const result = await store.revalidateTags(
							scopeOf(projectId),
							tags.slice(index, index + 500).map((tag) => ({ tag })),
							1_700_000_000_000,
						);
						expect(result.stored).toBe(true);
					}
				}
			}),
		);

		results.push(
			await measure("40 entries of 100-300 KB × 3 projects", async () => {
				for (const projectId of PROJECTS) {
					const keys = Array.from({ length: 40 }, (_, i) => `/big/${i}`);
					await inBatches(keys, 10, async (key) => {
						const size = 100_000 + Number(key.slice(5)) * 5_000;
						const result = await store.set(
							scopeOf(projectId),
							"cache",
							key,
							"x".repeat(size),
							false,
						);
						expect(result.stored).toBe(true);
					});
				}
			}),
		);

		const version =
			/^redis_version:(\S+)/m.exec(await redis.info("server"))?.[1] ?? "0";
		const MAX_OVERCOUNT = maxOvercount(version);
		console.info("nextjs-cache accounting redis", version, MAX_OVERCOUNT);
		for (const result of results) {
			// Deterministic: MEMORY USAGE of every key, plus the expiry entry and
			// bucket slot it leaves out (40 bytes per key, measured on 7.2 and 8).
			expect(result.counted, result.label).toBeGreaterThanOrEqual(
				result.memoryUsage + result.keysAdded * DICT_SLACK_PER_KEY,
			);
			expect(result.counted, result.label).toBeLessThanOrEqual(
				result.memoryUsage * MAX_OVERCOUNT,
			);
			// used_memory is instance-wide: on a shared Redis, keys of other
			// test files expiring meanwhile can lower it below what the new keys
			// alone use. Compare against it only when it is undisturbed.
			if (result.usedMemory >= result.memoryUsage) {
				expect(result.counted, result.label).toBeGreaterThanOrEqual(
					result.usedMemory,
				);
				expect(result.counted, result.label).toBeLessThanOrEqual(
					result.usedMemory * MAX_OVERCOUNT,
				);
			} else {
				console.warn(
					"nextjs-cache accounting: used_memory disturbed by other activity",
					result.label,
				);
			}
		}
	}, 180_000);
});
