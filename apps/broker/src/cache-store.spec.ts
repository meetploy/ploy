import { Redis } from "ioredis";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { logger, withRequestLogContext } from "@meetploy/logger";
import { fullHour } from "@meetploy/shared";

import { createCacheStore } from "./cache-store.js";
import { cacheRoutes } from "./routes/cache.js";

const LIMIT = 100_000;
const VALUE = "x".repeat(10_000);

const redis = new Redis({
	host: process.env.REDIS_HOST || "localhost",
	port: Number(process.env.REDIS_PORT) || 6380,
	password: process.env.REDIS_PASSWORD,
	db: 13,
});

const memoryInfo = (
	policy: string,
	maxMemory = 4 * LIMIT,
	systemMemory = 1e9,
) =>
	`# Memory\r\nused_memory:1000\r\ntotal_system_memory:${systemMemory}\r\nmaxmemory:${maxMemory}\r\nmaxmemory_policy:${policy}\r\n`;

function createStore(
	policy = "volatile-lru",
	maxMemory?: number,
	systemMemory?: number,
) {
	vi.spyOn(redis, "info").mockResolvedValue(
		memoryInfo(policy, maxMemory, systemMemory),
	);
	return createCacheStore(redis);
}

const entries = async (organizationId: string) =>
	(await redis.keys(`${organizationId}:*`)).sort();

const chargedBytes = async (organizationId: string) =>
	Number(await redis.zscore("cache-usage:organizations", organizationId));

/** The accounting matches the entries that exist. */
async function expectConsistent() {
	const ids = await redis.zrange("cache-usage:organizations", 0, -1);
	let total = 0;
	for (const id of ids) {
		const sizes = await redis.hgetall(`cache-usage:${id}:sizes`);
		const written = await redis.zrange(`cache-usage:${id}:written`, 0, -1);
		const expiry = await redis.zrange(`cache-usage:${id}:expiry`, 0, -1);
		expect(Object.keys(sizes).sort()).toEqual(written.sort());
		expect(written).toEqual(expect.arrayContaining(expiry));
		expect(await entries(id)).toEqual(written);
		const sum = Object.values(sizes).reduce((a, b) => a + Number(b), 0);
		expect(await chargedBytes(id)).toBe(sum);
		total += sum;
	}
	expect(Number(await redis.get("cache-usage:total"))).toBe(total);
	return total;
}

describe("cache store", () => {
	beforeEach(async () => {
		vi.restoreAllMocks();
		vi.stubEnv("CACHE_ORGANIZATION_LIMIT_BYTES", "");
		vi.stubEnv("CACHE_TOTAL_LIMIT_BYTES", "");
		await redis.flushdb();
	});

	afterAll(async () => {
		await redis.flushdb();
		await redis.quit();
	});

	it.each([
		["with", 60],
		["without", undefined],
	])(
		"stores entries of an organization while another is at its limit, %s expiry",
		async (_name, ttl) => {
			const store = createStore();
			for (let index = 0; index < 30; index++) {
				expect(await store.set("a", `a:c:${index}`, VALUE, ttl)).toBe(true);
			}
			for (let index = 0; index < 5; index++) {
				expect(await store.set("b", `b:c:${index}`, VALUE, 60)).toBe(true);
			}

			expect(await chargedBytes("a")).toBeLessThanOrEqual(LIMIT);
			expect((await entries("a")).length).toBeLessThan(10);
			expect(await entries("b")).toHaveLength(5);
		},
	);

	it("removes expired entries, then the ones written first", async () => {
		const store = createStore();
		const write = async (key: string, value: string, ttl?: number) => {
			await store.set("a", key, value, ttl);
			// Never two in one millisecond.
			await new Promise((resolve) => setTimeout(resolve, 2));
		};
		await write("a:c:first", VALUE);
		await write("a:c:short", VALUE, 1);
		await write("a:c:second", VALUE, 600);
		await write("a:c:third", VALUE);
		await write("a:c:soon", VALUE, 60);
		await write("a:c:first", VALUE);
		await vi.waitFor(
			async () => expect(await redis.exists("a:c:short")).toBe(0),
			{ timeout: 5000 },
		);
		const left = async (...names: string[]) =>
			await redis.exists(...names.map((name) => `a:c:${name}`));

		for (let index = 0; index < 5; index++) {
			await write(`a:c:x${index}`, VALUE);
		}
		expect(await left("first", "second", "third", "soon")).toBe(4);
		await write("a:c:y0", VALUE);
		expect(await left("second")).toBe(0);
		await write("a:c:y1", VALUE);
		expect(await left("third")).toBe(0);
		expect(await left("soon", "first", "x0", "y1")).toBe(4);
		await expectConsistent();
	});

	it.each(["off", "undecided"] as const)(
		"keeps only the full hour of a write with request logs %s",
		async (requestLogs) => {
			const store = createStore();
			const start = Date.now();
			await store.set("a", "a:c:full", VALUE);
			await withRequestLogContext({ requestLogs }, async () => {
				await store.set("a", "a:c:kept", VALUE);
				await store.set("a", "a:c:short", VALUE, 60);
			});
			const time = async (set: string, name: string) =>
				Number(await redis.zscore(`cache-usage:a:${set}`, `a:c:${name}`));

			expect(await time("written", "full")).toBeGreaterThanOrEqual(start);
			for (const name of ["kept", "short"]) {
				expect([
					fullHour(new Date(start)).getTime(),
					fullHour(new Date()).getTime(),
				]).toContain(await time("written", name));
			}
			expect(await time("expiry", "short")).toBeGreaterThanOrEqual(
				start + 60_000,
			);
			expect(await redis.ttl("a:c:short")).toBeGreaterThan(55);
			await expectConsistent();
		},
	);

	it("makes room among entries that have only the full hour", async () => {
		const store = createStore();
		await withRequestLogContext({ requestLogs: "off" }, async () => {
			for (let index = 0; index < 30; index++) {
				expect(await store.set("a", `a:c:${index}`, VALUE)).toBe(true);
				expect(await redis.exists(`a:c:${index}`)).toBe(1);
			}
		});
		expect(await chargedBytes("a")).toBeLessThanOrEqual(LIMIT);
		expect((await entries("a")).length).toBeGreaterThan(5);
		await expectConsistent();
	});

	it("keeps new entries with an expiry among many without", async () => {
		const store = createStore("volatile-lru", 4 * 1_000_000);
		for (let index = 0; index < 1000; index++) {
			await store.set("a", `a:c:${index}`, "x".repeat(1000));
		}
		for (let index = 0; index < 50; index++) {
			await store.set("a", `a:c:code-${index}`, "123456", 900);
		}
		for (let index = 0; index < 5; index++) {
			await store.set("a", `a:c:report-${index}`, VALUE, 600);
		}
		expect(await redis.keys("a:c:code-*")).toHaveLength(50);
		expect(await redis.keys("a:c:report-*")).toHaveLength(5);
		expect(await chargedBytes("a")).toBeLessThanOrEqual(1_000_000);
	});

	it("gives back the bytes of entries that are gone", async () => {
		const store = createStore();
		const all = () => Promise.resolve(new Set(["a", "b"]));
		for (let index = 0; index < 9; index++) {
			await store.set("a", `a:c:${index}`, VALUE);
		}
		await store.set("b", "b:c:1", VALUE);
		await redis.unlink(...(await entries("a")).slice(1));

		await store.sweep(all);

		await expectConsistent();
		await redis.unlink("a:c:0");
		await store.sweep(all);
		expect(await redis.zrange("cache-usage:organizations", 0, -1)).toEqual([
			"b",
		]);
		for (let index = 0; index < 8; index++) {
			await store.set("a", `a:c:new-${index}`, VALUE, 60);
		}
		expect(await entries("a")).toHaveLength(8);
		await expectConsistent();
	});

	it("makes room for a large value among many small ones", async () => {
		const store = createStore("volatile-lru", 4 * 2_000_000);
		await Promise.all(
			Array.from({ length: 3500 }, (_, index) =>
				store.set("a", `a:c:${index}`, "small", 60),
			),
		);
		const value = "x".repeat(1_700_000);

		expect(await store.set("a", "a:c:large", value)).toBe(true);
		expect(await redis.get("a:c:large")).toBe(value);
		expect(await chargedBytes("a")).toBeLessThanOrEqual(2_000_000);
	});

	it("counts an entry once and gives its bytes back", async () => {
		const store = createStore();
		await store.set("a", "a:c:1", VALUE, 60);
		const one = await chargedBytes("a");
		await store.set("a", "a:c:1", VALUE, 60);
		expect(await chargedBytes("a")).toBe(one);
		await store.set("a", "a:c:2", VALUE, 60);
		expect(await chargedBytes("a")).toBe(2 * one);

		await store.delete("a", "a:c:2");
		expect(await chargedBytes("a")).toBe(one);
		await store.delete("a", "a:c:1");
		expect(await redis.dbsize()).toBe(0);
	});

	it.each([600, undefined])(
		"counts at least the memory that entries and their accounting take, ttl %s",
		async (ttl) => {
			vi.stubEnv("CACHE_ORGANIZATION_LIMIT_BYTES", String(100 * LIMIT));
			vi.stubEnv("CACHE_TOTAL_LIMIT_BYTES", String(100 * LIMIT));
			const store = createCacheStore(redis);
			for (let index = 0; index < 1000; index++) {
				await store.set("a", `a:c:${index}`, "small", ttl);
			}

			const used = await Promise.all(
				(await redis.keys("*")).map((key) =>
					redis.memory("USAGE", key, "SAMPLES", 0),
				),
			);
			const share =
				used.reduce<number>((sum, bytes) => sum + Number(bytes), 0) /
				(await chargedBytes("a"));
			// The smallest entries take from a third (Redis 8.12) to four fifths
			// (Redis 7.0) of what is counted: newer sorted sets are smaller.
			expect(share).toBeGreaterThan(0.25);
			expect(share).toBeLessThan(1);
		},
	);

	it("takes room from the largest organizations when all together are at the limit", async () => {
		// 400,000 bytes for all: more than four full organizations need.
		const store = createStore("volatile-lru", 8 * LIMIT);
		vi.stubEnv("CACHE_ORGANIZATION_LIMIT_BYTES", String(LIMIT));
		for (let index = 0; index < 9; index++) {
			for (const id of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
				expect(await store.set(id, `${id}:c:${index}`, VALUE, 600)).toBe(true);
			}
		}
		expect(await expectConsistent()).toBeLessThanOrEqual(4 * LIMIT);
		const before = await chargedBytes("a");

		for (let index = 0; index < 4; index++) {
			expect(await store.set("new", `new:c:${index}`, VALUE, 60)).toBe(true);
		}

		expect(await entries("new")).toHaveLength(4);
		expect(await expectConsistent()).toBeLessThanOrEqual(4 * LIMIT);
		for (const id of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
			expect(await chargedBytes(id)).toBeGreaterThan(before / 2);
		}

		// One that writes on and on only replaces its own entries.
		for (let index = 0; index < 50; index++) {
			await store.set("a", `a:c:more-${index}`, VALUE, 600);
		}
		expect(await entries("new")).toHaveLength(4);
	});

	it("stores a large value of one organization among many small ones", async () => {
		const store = createStore("volatile-lru", 4 * LIMIT);
		for (let index = 0; index < 40; index++) {
			await store.set(`o${index}`, `o${index}:c:1`, VALUE, 600);
		}
		expect(await store.set("a", "a:c:1", "x".repeat(80_000), 60)).toBe(true);
		expect(await redis.exists("a:c:1")).toBe(1);
		expect(await expectConsistent()).toBeLessThanOrEqual(2 * LIMIT);
	});

	it("takes its limits from the settings", async () => {
		vi.stubEnv("CACHE_ORGANIZATION_LIMIT_BYTES", "50000");
		vi.stubEnv("CACHE_TOTAL_LIMIT_BYTES", "80000");
		const store = createStore("noeviction", 0);
		for (let index = 0; index < 10; index++) {
			await store.set("a", `a:c:${index}`, VALUE);
			await store.set("b", `b:c:${index}`, VALUE);
		}
		expect(await store.set("a", "a:c:large", "x".repeat(50_000))).toBe(false);
		expect(await chargedBytes("a")).toBeLessThanOrEqual(50_000);
		const total = await expectConsistent();
		expect(total).toBeLessThanOrEqual(80_000);
		expect(total).toBeGreaterThan(60_000);
	});

	it("has limits without maxmemory too", async () => {
		const store = createStore("noeviction", 0, 8 * LIMIT);
		for (let index = 0; index < 30; index++) {
			await store.set("a", `a:c:${index}`, VALUE);
			await store.set("b", `b:c:${index}`, VALUE);
			await store.set("c", `c:c:${index}`, VALUE);
		}
		expect(await chargedBytes("a")).toBeLessThanOrEqual(LIMIT);
		expect(await expectConsistent()).toBeLessThanOrEqual(2 * LIMIT);
	});

	it("counts entries that were there before and leaves other keys alone", async () => {
		const store = createStore();
		for (let index = 0; index < 30; index++) {
			await redis.set(`a:c:${index}`, VALUE);
		}
		await redis.set("b:c:1", VALUE, "EX", 600);
		await redis.set("platform:c:1", VALUE);
		await redis.xadd("a:stream", "*", "a", VALUE);

		await store.sweep((ids) =>
			Promise.resolve(new Set(ids.filter((id) => id !== "platform"))),
		);

		expect((await entries("b")).length).toBe(1);
		expect(await chargedBytes("b")).toBeGreaterThan(10_000);
		expect(await chargedBytes("a")).toBeGreaterThan(50_000);
		expect(await redis.exists("platform:c:1", "a:stream")).toBe(2);
		await redis.del("a:stream");
		expect((await entries("a")).length).toBeGreaterThan(5);
		expect(await chargedBytes("a")).toBeLessThanOrEqual(LIMIT);
		await expectConsistent();
		await store.sweep((ids) => Promise.resolve(new Set(ids)));
		await redis.del("platform:c:1");
	});

	it("leaves nothing behind once the entries expired", async () => {
		const store = createStore();
		await store.set("a", "a:c:1", VALUE, 1);
		await store.set("b", "b:c:1", VALUE, 1);
		await vi.waitFor(async () => expect(await redis.exists("a:c:1")).toBe(0), {
			timeout: 5000,
		});
		await vi.waitFor(
			async () => {
				await store.sweep(() => Promise.resolve(new Set()));
				expect(await redis.dbsize()).toBe(0);
			},
			{ timeout: 5000 },
		);
	});

	it("keeps counting when the settings of Redis are not available", async () => {
		const store = createStore();
		await store.set("a", "a:c:1", VALUE, 60);
		vi.spyOn(redis, "info").mockRejectedValue(new Error("not available"));

		await expect(
			createCacheStore(redis).sweep(() => Promise.resolve(new Set())),
		).rejects.toThrow("not available");
		expect(await chargedBytes("a")).toBeGreaterThan(0);
	});

	it("accepts values up to the limit and keeps the entry otherwise", async () => {
		const store = createStore();
		expect(await store.set("a", "a:c:1", VALUE)).toBe(true);
		expect(await store.set("a", "a:c:1", "x".repeat(LIMIT))).toBe(false);
		expect(await redis.get("a:c:1")).toBe(VALUE);
	});

	it("sets no limit with an allkeys policy", async () => {
		await createStore().set("a", "a:c:0", VALUE);
		const store = createStore("allkeys-lru");
		await store.sweep((ids) => Promise.resolve(new Set(ids)));
		for (let index = 0; index < 30; index++) {
			await store.set("a", `a:c:${index}`, VALUE, index % 2 ? 60 : undefined);
		}

		expect(await entries("a")).toHaveLength(30);
		expect(await redis.keys("cache-usage:*")).toEqual([]);
	});

	it("stores entries when the memory settings are not available", async () => {
		const store = createStore();
		vi.spyOn(redis, "info").mockRejectedValue(new Error("not available"));

		expect(await store.set("a", "a:c:1", VALUE, 60)).toBe(true);
		expect(await redis.get("a:c:1")).toBe(VALUE);
	});

	describe("with a real maxmemory", () => {
		const ROOM = 24 * 1024 * 1024;
		const KB = "x".repeat(1024);
		const organizations = Array.from({ length: 12 }, (_, i) => `full${i}`);
		let settings: [string, string][];

		beforeEach(async () => {
			settings = await Promise.all(
				["maxmemory", "maxmemory-policy"].map(
					async (name): Promise<[string, string]> => [
						name,
						((await redis.config("GET", name)) as string[])[1],
					],
				),
			);
		});

		afterEach(async () => {
			await redis.config("SET", ...settings[0]);
			await redis.config("SET", ...settings[1]);
		});

		/** Leaves Redis `ROOM` bytes and returns a function that reads the free part. */
		async function limitMemory(policy: string) {
			const used = async () =>
				Number(/^used_memory:(\d+)/m.exec(await redis.info("memory"))?.[1]);
			const max = (await used()) + ROOM;
			await redis.config("SET", "maxmemory", max);
			await redis.config("SET", "maxmemory-policy", policy);
			// Other tests share this Redis: count only what this one may use.
			vi.stubEnv("CACHE_TOTAL_LIMIT_BYTES", String(ROOM / 2));
			vi.stubEnv("CACHE_ORGANIZATION_LIMIT_BYTES", String(ROOM / 4));
			return async () => max - (await used());
		}

		const inBatches = async (
			count: number,
			write: (index: number) => Promise<unknown>,
		) => {
			for (let start = 0; start < count; start += 500) {
				await Promise.all(
					Array.from({ length: Math.min(500, count - start) }, (_, index) =>
						write(start + index),
					),
				);
			}
		};

		async function expectOthersCanWrite(
			store: ReturnType<typeof createCacheStore>,
			free: () => Promise<number>,
		) {
			for (let index = 0; index < 100; index++) {
				await redis.xadd("stream", "*", "a", KB);
				expect(await store.set("small", `small:c:${index}`, KB, 60)).toBe(true);
			}
			expect(await redis.xlen("stream")).toBe(100);
			expect(await entries("small")).toHaveLength(100);
			expect(await free()).toBeGreaterThan(ROOM / 4);
		}

		it.each([
			["volatile-lru", 600],
			["volatile-lru", undefined],
			["noeviction", undefined],
		])(
			"many full organizations leave room for streams and others: %s, ttl %s",
			async (policy, ttl) => {
				const free = await limitMemory(policy);
				const store = createCacheStore(redis);
				await redis.set("platform", "kept");

				await inBatches(30_000, async (index) => {
					const id = organizations[index % organizations.length];
					expect(await store.set(id, `${id}:c:${index}`, KB, ttl)).toBe(true);
				});

				await expectOthersCanWrite(store, free);
				expect(await redis.get("platform")).toBe("kept");
			},
		);

		it("makes room in a Redis that is already full of cache entries", async () => {
			const free = await limitMemory("noeviction");
			await redis.set("platform", "kept");
			await expect(
				inBatches(40_000, (index) =>
					redis.set(`full${index % 12}:c:${index}`, KB),
				),
			).rejects.toThrow("OOM");
			// The refused writes free their buffers: stay full without them.
			const [, max] = (await redis.config("GET", "maxmemory")) as string[];
			await redis.config("SET", "maxmemory", Number(max) - 1024 * 1024);
			await expect(redis.xadd("stream", "*", "a", KB)).rejects.toThrow("OOM");

			const store = createCacheStore(redis);
			const stop = store.startSweeper((ids) =>
				Promise.resolve(new Set(ids.filter((id) => id.startsWith("full")))),
			);
			await stop();

			await expectOthersCanWrite(store, free);
			expect(await redis.get("platform")).toBe("kept");
			expect(await redis.dbsize()).toBeGreaterThan(1000);
		});
	});

	it("logs once a minute that an organization reached its limit", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		vi.spyOn(redis, "info").mockResolvedValue(memoryInfo("volatile-lru"));
		let now = 0;
		const store = createCacheStore(redis, () => now);
		const fill = async () => {
			for (let index = 0; index < 20; index++) {
				await store.set("a", `a:c:${index}`, VALUE, 60);
			}
		};

		await fill();
		await fill();
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0][1]).toMatchObject({
			organizationId: "a",
			limits: { organization: LIMIT, total: 2 * LIMIT },
			stored: true,
		});
		now = 60_000;
		await fill();
		expect(warn).toHaveBeenCalledTimes(2);
	});

	it("answers 413 for a value over the limit", async () => {
		vi.spyOn(Redis.prototype, "info").mockResolvedValue(
			memoryInfo("volatile-lru"),
		);
		const call = async (action: string, value?: string) => {
			const response = await cacheRoutes.request(`/${action}`, {
				method: "POST",
				body: JSON.stringify({
					organizationId: "cache-route-test",
					cacheName: "c",
					key: "k",
					value,
				}),
			});
			return { status: response.status, body: await response.json() };
		};

		expect((await call("set", "x".repeat(LIMIT))).status).toBe(413);
		expect((await call("set", VALUE)).status).toBe(200);
		expect((await call("get")).body).toEqual({ success: true, value: VALUE });
		expect((await call("delete")).status).toBe(200);
		expect((await call("get")).body).toEqual({ success: true, value: null });
	});
});
