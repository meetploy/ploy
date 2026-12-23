import { Redis } from "ioredis";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { logger } from "@meetploy/logger";

import { createCacheStore } from "./cache-store.js";
import { cacheRoutes } from "./routes/cache.js";

const LIMIT = 100_000;
const VALUE = "x".repeat(10_000);

const redis = new Redis({
	host: process.env.REDIS_HOST || "localhost",
	port: Number(process.env.REDIS_PORT) || 6380,
	password: process.env.REDIS_PASSWORD,
	db: 14,
});

const memoryInfo = (policy: string, maxMemory = 4 * LIMIT) =>
	`# Memory\r\nused_memory:1000\r\nmaxmemory:${maxMemory}\r\nmaxmemory_policy:${policy}\r\n`;

function createStore(policy = "volatile-lru", maxMemory?: number) {
	vi.spyOn(redis, "info").mockResolvedValue(memoryInfo(policy, maxMemory));
	return createCacheStore(redis);
}

const entries = async (organizationId: string) =>
	(await redis.keys(`${organizationId}:*`)).sort();

const chargedBytes = async (organizationId: string) =>
	Number(await redis.hget(`cache-usage:${organizationId}:sizes`, ""));

describe("cache store", () => {
	beforeEach(async () => {
		vi.restoreAllMocks();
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

	it("removes the entries that expire soonest, then the oldest without expiry", async () => {
		const store = createStore();
		await store.set("a", "a:c:kept-1", VALUE);
		await store.set("a", "a:c:late", VALUE, 600);
		await store.set("a", "a:c:soon", VALUE, 60);
		const fill = async (count: number, prefix: string) => {
			for (let index = 0; index < count; index++) {
				await store.set("a", `a:c:${prefix}${index}`, VALUE);
			}
		};

		await fill(7, "x");
		expect(await redis.exists("a:c:soon")).toBe(0);
		expect(await redis.exists("a:c:late", "a:c:kept-1")).toBe(2);
		await fill(1, "y");
		expect(await redis.exists("a:c:late")).toBe(0);
		expect(await redis.exists("a:c:kept-1")).toBe(1);
		await fill(1, "z");
		expect(await redis.exists("a:c:kept-1")).toBe(0);
		expect(await redis.exists("a:c:x0", "a:c:z0")).toBe(2);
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

	it("leaves nothing behind once the last entry expires", async () => {
		const store = createStore();
		await store.set("a", "a:c:1", VALUE, 1);
		await store.set("a", "a:c:2", VALUE, 60);
		expect(await redis.ttl("cache-usage:a:sizes")).toBeGreaterThan(50);
		await store.set("a", "a:c:3", VALUE);
		expect(await redis.ttl("cache-usage:a:sizes")).toBe(-1);

		await store.set("b", "b:c:1", VALUE, 1);
		await vi.waitFor(async () => expect(await redis.keys("*b:*")).toEqual([]), {
			timeout: 5000,
		});
	});

	it("accepts values up to the limit and keeps the entry otherwise", async () => {
		const store = createStore();
		expect(await store.set("a", "a:c:1", VALUE)).toBe(true);
		expect(await store.set("a", "a:c:1", "x".repeat(LIMIT))).toBe(false);
		expect(await redis.get("a:c:1")).toBe(VALUE);
	});

	it.each([
		["allkeys-lru", 4 * LIMIT],
		["noeviction", 0],
	])("sets no limit with %s and maxmemory %i", async (policy, maxMemory) => {
		const store = createStore(policy, maxMemory);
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
			limitBytes: LIMIT,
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
