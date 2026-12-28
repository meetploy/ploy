import { Hono } from "hono";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { createNextjsCacheService } from "@/nextjs-cache-service.js";

import { renderPlatformMetrics } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";

import {
	createRedisMemoryGuard,
	NextjsCacheCircuitBreaker,
	parseRedisMemoryInfo,
} from "./nextjs-cache-guards.js";
import {
	nextjsCacheConfigError,
	resolveNextjsCacheLimits,
	staleKey,
} from "./nextjs-cache-scripts.js";
import {
	createNextjsCacheRedis,
	NEXTJS_CACHE_RUNTIME_ROUTE,
} from "./nextjs-cache.js";
import {
	callerFor,
	createApp,
	createTestRedis,
	PROJECT_A,
	resetTestDb,
	scopeA,
	sleep,
	startFakeRedis,
	testLimits,
	type FakeRedis,
} from "./nextjs-cache.test-helpers.js";

import type { Redis } from "ioredis";

const redis = createTestRedis();

beforeAll(async () => {
	await redis.ping();
});

beforeEach(async () => {
	await resetTestDb(redis);
});

afterAll(() => {
	redis.disconnect();
});

describe("NextjsCacheCircuitBreaker", () => {
	it("opens after consecutive failures, lets one probe through after the cool-down, and closes on its success", () => {
		let now = 0;
		const breaker = new NextjsCacheCircuitBreaker(
			{ circuitFailureThreshold: 5, circuitOpenMs: 30_000 },
			() => now,
		);
		for (let index = 0; index < 4; index++) {
			breaker.settle(breaker.acquire(), "failure");
		}
		expect(breaker.state).toBe("closed");
		// A success resets the streak.
		breaker.settle(breaker.acquire(), "success");
		for (let index = 0; index < 4; index++) {
			breaker.settle(breaker.acquire(), "failure");
		}
		expect(breaker.acquire()).toBe("closed");
		breaker.settle("closed", "failure");
		expect(breaker.state).toBe("open");
		expect(breaker.acquire()).toBe("open");

		now = 29_999;
		expect(breaker.acquire()).toBe("open");
		now = 30_000;
		expect(breaker.state).toBe("half_open");
		const probe = breaker.acquire();
		expect(probe).toBe("probe");
		// Only one probe at a time.
		expect(breaker.acquire()).toBe("open");
		breaker.settle(probe, "failure");
		expect(breaker.acquire()).toBe("open");

		now = 60_000;
		const second = breaker.acquire();
		expect(second).toBe("probe");
		// A probe that never reached Redis frees the slot without a verdict.
		breaker.settle(second, undefined);
		const third = breaker.acquire();
		expect(third).toBe("probe");
		breaker.settle(third, "success");
		expect(breaker.state).toBe("closed");
		expect(breaker.acquire()).toBe("closed");
	});

	it("opens at once when tripped", () => {
		const breaker = new NextjsCacheCircuitBreaker({
			circuitFailureThreshold: 5,
			circuitOpenMs: 30_000,
		});
		breaker.trip();
		expect(breaker.acquire()).toBe("open");
	});
});

describe("ISR Redis client options", () => {
	let fake: FakeRedis | undefined;
	let client: Redis | undefined;

	afterEach(async () => {
		client?.disconnect();
		client = undefined;
		await fake?.close();
		fake = undefined;
	});

	async function outcome(promise: Promise<unknown>, waitMs: number) {
		return await Promise.race([
			promise.then(
				() => "resolved",
				(error: unknown) =>
					error instanceof Error ? error.message : String(error),
			),
			sleep(waitMs).then(() => "still waiting"),
		]);
	}

	it("enableOfflineQueue: false — a command while not connected fails at once", async () => {
		fake = await startFakeRedis("silent");
		client = createNextjsCacheRedis(testLimits({ commandTimeoutMs: 2000 }), {
			host: "127.0.0.1",
			port: fake.port,
		});
		client.on("error", () => undefined);
		const started = Date.now();
		expect(await outcome(client.get("k"), 1000)).toMatch(
			/enableOfflineQueue options is false/,
		);
		expect(Date.now() - started).toBeLessThan(200);
	});

	it("commandTimeout — a command the server never answers fails after the timeout", async () => {
		fake = await startFakeRedis("handshake-then-silent");
		client = createNextjsCacheRedis(testLimits({ commandTimeoutMs: 100 }), {
			host: "127.0.0.1",
			port: fake.port,
		});
		client.on("error", () => undefined);
		await client.connect();
		const started = Date.now();
		expect(await outcome(client.get("k"), 1500)).toMatch(/timed out/i);
		expect(Date.now() - started).toBeLessThan(1000);
	});

	it("maxRetriesPerRequest: 1 — a command is retried at most once across reconnects", async () => {
		fake = await startFakeRedis("handshake-then-drop");
		client = createNextjsCacheRedis(testLimits({ commandTimeoutMs: 10_000 }), {
			host: "127.0.0.1",
			port: fake.port,
		});
		client.on("error", () => undefined);
		await client.connect();
		// The default (20) would keep reconnecting for ~10 s.
		expect(await outcome(client.get("k"), 3000)).toMatch(
			/max retries per request limit \(which is 1\)/,
		);
	});

	it("refuses the platform database", () => {
		expect(() => createNextjsCacheRedis(testLimits({ redisDb: 0 }))).toThrow(
			/NEXTJS_CACHE_REDIS_DB=0/,
		);
	});
});

describe("NEXTJS_CACHE_REDIS_DB=0", () => {
	it("disables the cache at startup with a clear log line and answers every call with a miss", async () => {
		const limits = resolveNextjsCacheLimits({ NEXTJS_CACHE_REDIS_DB: "0" });
		expect(limits.redisDb).toBe(0);
		expect(nextjsCacheConfigError(limits)).toMatch(/platform database/);
		expect(nextjsCacheConfigError(resolveNextjsCacheLimits({}))).toBe(
			undefined,
		);

		const error = vi.spyOn(logger, "error");
		const service = createNextjsCacheService({
			env: { NEXTJS_CACHE_REDIS_DB: "0" },
			checkScope: async () => true,
		});
		expect(service.disabledReason).toMatch(/NEXTJS_CACHE_REDIS_DB=0/);
		expect(service.redis).toBeUndefined();
		expect(error).toHaveBeenCalledWith(
			"Next.js ISR cache disabled at startup",
			expect.objectContaining({ event: "nextjs_cache_disabled" }),
		);
		error.mockRestore();

		const app = new Hono();
		app.post(NEXTJS_CACHE_RUNTIME_ROUTE, service.handler);
		const call = callerFor(app);
		expect(await call(scopeA, "get", { key: "/a" })).toEqual({
			status: 200,
			json: { success: false, error: "disabled", value: null },
		});
		expect(await call(scopeA, "set", { key: "/a", value: "x" })).toEqual({
			status: 200,
			json: { success: false, error: "disabled", stored: false },
		});
		await service.startSweeper()();
	});
});

describe("circuit breaker against an unresponsive Redis", () => {
	let fake: FakeRedis | undefined;
	let service: ReturnType<typeof createNextjsCacheService> | undefined;

	afterEach(async () => {
		service?.redis?.disconnect();
		service = undefined;
		await fake?.close();
		fake = undefined;
	});

	function serviceOn(port: number) {
		service = createNextjsCacheService({
			env: {
				NEXTJS_CACHE_REDIS_DB: "15",
				NEXTJS_CACHE_COMMAND_TIMEOUT_MS: "100",
				NEXTJS_CACHE_OPERATION_TIMEOUT_MS: "300",
			},
			checkScope: async () => true,
			connection: { host: "127.0.0.1", port },
		});
		service.redis?.on("error", () => undefined);
		const app = new Hono();
		app.post(NEXTJS_CACHE_RUNTIME_ROUTE, service.handler);
		return callerFor(app);
	}

	async function timed(call: ReturnType<typeof callerFor>) {
		const started = Date.now();
		const result = await call(scopeA, "get", { key: "/a" });
		return { ms: Date.now() - started, json: result.json };
	}

	it("answers at once once open, against a server that accepts and never replies", async () => {
		fake = await startFakeRedis("silent");
		const call = serviceOn(fake.port);
		for (let index = 0; index < 6; index++) {
			const { json } = await timed(call);
			expect(json).toMatchObject({ success: false, value: null });
		}
		for (let index = 0; index < 20; index++) {
			const { ms, json } = await timed(call);
			expect(json).toEqual({
				success: false,
				error: "circuit_open",
				value: null,
			});
			expect(ms).toBeLessThan(50);
		}
		expect(renderPlatformMetrics()).toMatch(
			/ploy_nextjs_cache_operations_total\{op="get",outcome="circuit_open"\} \d+/,
		);
	});

	it("stops waiting for a ready Redis that stopped answering commands", async () => {
		fake = await startFakeRedis("handshake-then-silent");
		const call = serviceOn(fake.port);
		const slow: number[] = [];
		for (let index = 0; index < 5; index++) {
			const { ms, json } = await timed(call);
			expect(json).toMatchObject({ success: false, value: null });
			slow.push(ms);
		}
		// Each command first waits for its timeout (here 100 ms)…
		expect(Math.max(...slow)).toBeGreaterThanOrEqual(90);
		// …until the breaker opens: then calls skip Redis entirely.
		for (let index = 0; index < 20; index++) {
			const { ms, json } = await timed(call);
			expect(json.error).toBe("circuit_open");
			expect(ms).toBeLessThan(50);
		}
	});
});

describe("real-memory safety valve", () => {
	function stubInfo(used: number, max: number) {
		return {
			info: vi.fn(
				async () =>
					`# Memory\r\nused_memory:${used}\r\nused_memory_human:1M\r\nmaxmemory:${max}\r\nmaxmemory_policy:volatile-lru\r\n`,
			),
		};
	}

	it("parses INFO memory", () => {
		expect(
			parseRedisMemoryInfo(
				"# Memory\r\nused_memory:11241448\r\nused_memory_peak:12370000\r\nmaxmemory:1073741824\r\n",
			),
		).toEqual({ usedMemory: 11241448, maxMemory: 1073741824 });
		expect(parseRedisMemoryInfo("# Memory\r\n")).toBeUndefined();
	});

	it("samples INFO at most every 10 s and publishes the gauges", async () => {
		let now = 0;
		const stub = stubInfo(800, 1000);
		const guard = createRedisMemoryGuard(stub, testLimits(), () => now);
		expect(await guard.writesRefused()).toBe(true);
		now = 9_999;
		await Promise.all([guard.writesRefused(), guard.writesRefused()]);
		expect(stub.info).toHaveBeenCalledTimes(1);
		now = 10_000;
		await guard.writesRefused();
		expect(stub.info).toHaveBeenCalledTimes(2);
		const metrics = renderPlatformMetrics();
		expect(metrics).toContain("ploy_nextjs_cache_redis_used_memory_bytes 800");
		expect(metrics).toContain("ploy_nextjs_cache_redis_maxmemory_bytes 1000");
	});

	it("refuses only above the configured ratio of maxmemory, never without maxmemory", async () => {
		const limits = testLimits();
		expect(
			await createRedisMemoryGuard(stubInfo(700, 1000), limits).writesRefused(),
		).toBe(false);
		expect(
			await createRedisMemoryGuard(stubInfo(701, 1000), limits).writesRefused(),
		).toBe(true);
		expect(
			await createRedisMemoryGuard(
				stubInfo(10 ** 12, 0),
				limits,
			).writesRefused(),
		).toBe(false);
		expect(
			resolveNextjsCacheLimits({ NEXTJS_CACHE_MAX_USED_MEMORY_RATIO: "0.5" })
				.maxUsedMemoryRatio,
		).toBe(0.5);
		expect(
			resolveNextjsCacheLimits({ NEXTJS_CACHE_MAX_USED_MEMORY_RATIO: "2" })
				.maxUsedMemoryRatio,
		).toBe(0.7);
	});

	it("refuses entry writes as memory, keeps reads, and turns tag writes into the stale marker", async () => {
		let pressure = false;
		const memory = {
			writesRefused: vi.fn(async () => pressure),
		};
		const { call } = createApp(redis, { memory, now: () => 5_000 });
		expect((await call(scopeA, "set", { key: "/a", value: "x" })).json).toEqual(
			{ success: true, stored: true },
		);

		pressure = true;
		expect((await call(scopeA, "set", { key: "/b", value: "y" })).json).toEqual(
			{ success: true, stored: false, reason: "memory" },
		);
		expect((await call(scopeA, "get", { key: "/a" })).json).toEqual({
			success: true,
			value: "x",
			staleBefore: 0,
		});
		expect(
			(await call(scopeA, "tags/revalidate", { tags: ["models"] })).json,
		).toEqual({
			success: true,
			stored: false,
			degraded: "project-stale",
			reason: "memory",
		});
		expect(await redis.get(staleKey(PROJECT_A))).toBe("5000");
		expect((await call(scopeA, "get", { key: "/a" })).json.staleBefore).toBe(
			5000,
		);
	});
});
