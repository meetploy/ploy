import { createServer, type Server } from "node:net";

import { Hono } from "hono";
import { Redis } from "ioredis";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import {
	recomputeNextjsCacheGlobal,
	startNextjsCacheSweeper,
	sweepNextjsCache,
	type ProjectUsage,
} from "@/nextjs-cache-sweeper.js";

import { logger } from "@meetploy/logger";

import {
	DEFAULT_NEXTJS_CACHE_LIMITS,
	GLOBAL_BYTES_KEY,
	PROJECTS_KEY,
	entryTtlMs,
	lockWindowKey,
	projectAccountingKeys,
	resolveNextjsCacheLimits,
	SET_ENTRY_SCRIPT,
	tagKey,
	type NextjsCacheLimits,
	nextjsCacheDisabled,
} from "./nextjs-cache-scripts.js";
import {
	connectOnFirstUse,
	createNextjsCacheRedis,
	createNextjsCacheRuntimeHandler,
	createNextjsCacheStore,
	createScopeVerifier,
	NEXTJS_CACHE_RUNTIME_ROUTE,
	type NextjsCacheScope,
	type NextjsCacheStore,
} from "./nextjs-cache.js";

// Runs against the compose Redis on its own logical database, never the ISR
// database (1) or the platform's (0).
const TEST_DB = Number(process.env.NEXTJS_CACHE_TEST_REDIS_DB ?? 15);
const redis = new Redis({
	host: process.env.REDIS_HOST || "localhost",
	port: Number(process.env.REDIS_PORT) || 6380,
	password: process.env.REDIS_PASSWORD,
	db: TEST_DB,
	maxRetriesPerRequest: 1,
});

const ORG = "org-a";
const PROJECT_A = "project-a";
const PROJECT_B = "project-b";
const DEPLOYMENT_A = "deployment-a";
const DEPLOYMENT_B = "deployment-b";
const scopeA: NextjsCacheScope = {
	organizationId: ORG,
	projectId: PROJECT_A,
	deploymentId: DEPLOYMENT_A,
};
const scopeB: NextjsCacheScope = {
	organizationId: ORG,
	projectId: PROJECT_B,
	deploymentId: DEPLOYMENT_B,
};

function testLimits(overrides: Partial<NextjsCacheLimits> = {}) {
	return { ...DEFAULT_NEXTJS_CACHE_LIMITS, redisDb: TEST_DB, ...overrides };
}

function runtimePath(scope: NextjsCacheScope, action: string): string {
	return `/runtime/${scope.organizationId}/${scope.projectId}/${scope.deploymentId}/nextjs-cache/${scope.projectId}/isr/${action}`;
}

function createApp(
	options: {
		limits?: NextjsCacheLimits;
		store?: NextjsCacheStore;
		active?: (scope: NextjsCacheScope) => boolean | Promise<boolean>;
		connect?: () => Promise<void>;
		disabled?: boolean;
	} = {},
) {
	const limits = options.limits ?? testLimits();
	const store = options.store ?? createNextjsCacheStore(redis, limits);
	const check = vi.fn(async (scope: NextjsCacheScope) =>
		options.active ? await options.active(scope) : true,
	);
	const app = new Hono();
	app.post(
		NEXTJS_CACHE_RUNTIME_ROUTE,
		createNextjsCacheRuntimeHandler({
			store,
			limits,
			connect: options.connect,
			disabled: options.disabled,
			verifyScope: createScopeVerifier(check, limits.scopeMemoMs),
		}),
	);
	const call = async (
		scope: NextjsCacheScope,
		action: string,
		body: unknown,
		path = runtimePath(scope, action),
	) => {
		const response = await app.request(path, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		return {
			status: response.status,
			json: (await response.json()) as Record<string, unknown>,
		};
	};
	return { app, call, check, limits };
}

async function seedGlobalCounter(): Promise<void> {
	await redis.set(GLOBAL_BYTES_KEY, 0);
}

async function trackedKeys(projectId: string): Promise<string[]> {
	return await redis.hkeys(projectAccountingKeys(projectId).sizes);
}

beforeAll(async () => {
	await redis.ping();
});

beforeEach(async () => {
	await redis.flushdb();
	await seedGlobalCounter();
});

afterAll(() => {
	redis.disconnect();
});

describe("script loading", () => {
	it("runs scripts by SHA and loads them with EVAL only when Redis lacks them", async () => {
		const { call } = createApp();
		await redis.script("FLUSH");
		const evalSpy = vi.spyOn(redis, "eval");
		const evalshaSpy = vi.spyOn(redis, "evalsha");
		try {
			expect(
				(await call(scopeA, "set", { key: "/a", value: "x" })).json,
			).toEqual({ success: true, stored: true });
			expect(evalSpy).toHaveBeenCalledTimes(1);
			expect(
				(await call(scopeA, "set", { key: "/b", value: "y" })).json,
			).toEqual({ success: true, stored: true });
			expect(evalSpy).toHaveBeenCalledTimes(1);
			expect(evalshaSpy).toHaveBeenCalledTimes(2);
		} finally {
			evalSpy.mockRestore();
			evalshaSpy.mockRestore();
		}
	});
});

describe("limits", () => {
	it("uses the planned defaults", () => {
		const limits = resolveNextjsCacheLimits({});
		expect(limits).toMatchObject({
			redisDb: 1,
			commandTimeoutMs: 500,
			maxEntryBytes: 1024 * 1024,
			projectQuotaBytes: 64 * 1024 * 1024,
			globalCeilingBytes: 256 * 1024 * 1024,
			maxTags: 10_000,
			maxTagLength: 256,
			tagTtlMs: 30 * 24 * 60 * 60 * 1000,
			lockTtlMs: 30_000,
			sweepIntervalMs: 5 * 60 * 1000,
			scopeMemoMs: 10_000,
		});
	});

	it("takes NEXTJS_CACHE_* overrides and ignores malformed ones", () => {
		const limits = resolveNextjsCacheLimits({
			NEXTJS_CACHE_PROJECT_QUOTA_BYTES: "1000",
			NEXTJS_CACHE_MAX_ENTRY_BYTES: "1e9",
			NEXTJS_CACHE_TAG_TTL_MS: "0",
			NEXTJS_CACHE_REDIS_DB: "3",
		});
		expect(limits.projectQuotaBytes).toBe(1000);
		expect(limits.maxEntryBytes).toBe(1024 * 1024);
		expect(limits.tagTtlMs).toBe(30 * 24 * 60 * 60 * 1000);
		expect(limits.redisDb).toBe(3);
	});

	it("clamps the entry TTL to twice the revalidate between 1 h and 7 d", () => {
		const limits = DEFAULT_NEXTJS_CACHE_LIMITS;
		expect(entryTtlMs(60, limits)).toBe(60 * 60 * 1000);
		expect(entryTtlMs(4 * 60 * 60, limits)).toBe(8 * 60 * 60 * 1000);
		expect(entryTtlMs(30 * 24 * 60 * 60, limits)).toBe(7 * 24 * 60 * 60 * 1000);
		expect(entryTtlMs(false, limits)).toBe(7 * 24 * 60 * 60 * 1000);
		expect(entryTtlMs(undefined, limits)).toBe(7 * 24 * 60 * 60 * 1000);
	});
});

describe("nextjs-cache routes", () => {
	it("stores and reads an entry", async () => {
		const { call } = createApp();
		expect(
			(
				await call(scopeA, "set", {
					key: "/pricing",
					value: '{"html":"<p>1</p>"}',
					revalidate: 60,
				})
			).json,
		).toEqual({ success: true, stored: true });
		expect((await call(scopeA, "get", { key: "/pricing" })).json).toEqual({
			success: true,
			value: '{"html":"<p>1</p>"}',
		});
		expect(
			(await call(scopeA, "get", { key: "/pricing", cacheType: "fetch" })).json,
		).toEqual({ success: true, value: null });
	});

	it("puts a TTL on every entry, tag and lock and none on accounting keys", async () => {
		const { call, limits } = createApp();
		await call(scopeA, "set", { key: "/a", value: "x", revalidate: 60 });
		await call(scopeA, "set", { key: "/b", value: "x", revalidate: false });
		await call(scopeA, "tags/revalidate", { tags: ["models"] });
		await call(scopeA, "lock", { url: "/a?x=1" });

		const keys = await redis.keys("isr:*");
		const accounting = new Set<string>([
			...Object.values(projectAccountingKeys(PROJECT_A)),
			GLOBAL_BYTES_KEY,
			PROJECTS_KEY,
		]);
		const ttlKeys = keys.filter((key) => !accounting.has(key));
		// Two entries, one tag record, one lock and the lock window counter.
		expect(ttlKeys).toHaveLength(5);
		for (const key of ttlKeys) {
			const ttl = await redis.pttl(key);
			expect(ttl, key).toBeGreaterThan(0);
			if (key.includes(":e:")) {
				expect(ttl).toBeLessThanOrEqual(limits.maxEntryTtlMs);
			} else if (key.includes(":t:")) {
				expect(ttl).toBeLessThanOrEqual(limits.tagTtlMs);
				expect(ttl).toBeGreaterThan(limits.tagTtlMs - 60_000);
			} else {
				expect(ttl).toBeLessThanOrEqual(limits.lockTtlMs);
			}
		}
		const entryTtls = await Promise.all(
			ttlKeys
				.filter((key) => key.includes(":e:"))
				.map((key) => redis.pttl(key)),
		);
		expect(Math.min(...entryTtls)).toBeLessThanOrEqual(60 * 60 * 1000);
		expect(Math.max(...entryTtls)).toBeGreaterThan(6 * 24 * 60 * 60 * 1000);

		for (const key of accounting) {
			expect(await redis.exists(key), key).toBe(1);
			expect(await redis.pttl(key), key).toBe(-1);
		}
	});

	it("accounts value bytes plus overhead in project and global counters", async () => {
		const { call, limits } = createApp();
		await call(scopeA, "set", { key: "/a", value: "x".repeat(1000) });
		const accounting = projectAccountingKeys(PROJECT_A);
		const expected = 1000 + limits.entryOverheadBytes;
		expect(Number(await redis.get(accounting.bytes))).toBe(expected);
		expect(Number(await redis.get(GLOBAL_BYTES_KEY))).toBe(expected);
		// Replacing an entry accounts only the difference.
		await call(scopeA, "set", { key: "/a", value: "x".repeat(400) });
		expect(Number(await redis.get(accounting.bytes))).toBe(
			400 + limits.entryOverheadBytes,
		);
		await call(scopeA, "delete", { key: "/a" });
		expect(Number(await redis.get(accounting.bytes))).toBe(0);
		expect(Number(await redis.get(GLOBAL_BYTES_KEY))).toBe(0);
		expect(await call(scopeA, "get", { key: "/a" })).toMatchObject({
			json: { value: null },
		});
	});

	it("rejects an oversized entry and logs it", async () => {
		const warn = vi.spyOn(logger, "warn");
		const limits = testLimits({ maxEntryBytes: 1000 });
		const { call } = createApp({ limits });
		const result = await call(scopeA, "set", {
			key: "/big",
			value: "x".repeat(1001),
		});
		expect(result.status).toBe(200);
		expect(result.json).toEqual({
			success: true,
			stored: false,
			reason: "size",
		});
		expect(await trackedKeys(PROJECT_A)).toEqual([]);
		expect(warn).toHaveBeenCalledWith("nextjs_cache_rejected", {
			event: "nextjs_cache_rejected",
			projectId: PROJECT_A,
			deploymentId: DEPLOYMENT_A,
			operation: "set",
			reason: "size",
			bytes: 1001 + limits.entryOverheadBytes,
		});
		warn.mockRestore();
	});

	it("enforces the entry size in Lua as well", async () => {
		const accounting = projectAccountingKeys(PROJECT_A);
		// Called directly, bypassing the Node check: the script still refuses.
		const raw = await redis.eval(
			SET_ENTRY_SCRIPT,
			7,
			"isr:{project-a}:e:deployment-a:cache:k",
			accounting.sizes,
			accounting.entryIndex,
			accounting.tagIndex,
			accounting.bytes,
			GLOBAL_BYTES_KEY,
			PROJECTS_KEY,
			"x".repeat(1001),
			1000,
			1000,
			DEFAULT_NEXTJS_CACHE_LIMITS.projectQuotaBytes,
			DEFAULT_NEXTJS_CACHE_LIMITS.globalCeilingBytes,
			256,
			32,
			32,
			PROJECT_A,
		);
		expect(raw).toEqual(["rejected", "size", 1257, 0, -1]);
		expect(await redis.exists("isr:{project-a}:e:deployment-a:cache:k")).toBe(
			0,
		);
	});

	it("refuses an oversized body from its Content-Length before reading it", async () => {
		const limits = testLimits({ maxEntryBytes: 1000 });
		const { app } = createApp({ limits });
		let pulled = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled++;
				controller.enqueue(new TextEncoder().encode("x".repeat(1024)));
			},
		});
		const response = await app.request(runtimePath(scopeA, "set"), {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Content-Length": String(10 * 1024 * 1024),
			},
			body,
			// @ts-expect-error Node's fetch needs duplex for a stream body.
			duplex: "half",
		});
		expect(response.status).toBe(413);
		expect(await response.json()).toEqual({
			success: false,
			stored: false,
			reason: "size",
		});
		expect(pulled).toBeLessThanOrEqual(1);
	});

	it("stops reading a body without a length once it passes the bound", async () => {
		const limits = testLimits({ maxEntryBytes: 1000 });
		const { app } = createApp({ limits });
		let pulled = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled++;
				controller.enqueue(new TextEncoder().encode("x".repeat(16 * 1024)));
			},
		});
		const response = await app.request(runtimePath(scopeA, "set"), {
			method: "POST",
			body,
			// @ts-expect-error Node's fetch needs duplex for a stream body.
			duplex: "half",
		});
		expect(response.status).toBe(413);
		expect(pulled).toBeLessThan(10);
	});

	it("evicts the project's own soonest-expiring entries to fit its quota", async () => {
		const overhead = DEFAULT_NEXTJS_CACHE_LIMITS.entryOverheadBytes;
		const limits = testLimits({ projectQuotaBytes: 3 * (1000 + overhead) });
		const { call } = createApp({ limits });
		await call(scopeA, "set", {
			key: "/1",
			value: "a".repeat(1000),
			revalidate: 60,
		});
		await call(scopeA, "set", {
			key: "/2",
			value: "b".repeat(1000),
			revalidate: 10_000,
		});
		await call(scopeA, "set", {
			key: "/3",
			value: "c".repeat(1000),
			revalidate: 20_000,
		});
		const fourth = await call(scopeA, "set", {
			key: "/4",
			value: "d".repeat(1000),
			revalidate: 30_000,
		});
		expect(fourth.json).toEqual({ success: true, stored: true });
		// /1 expires first, so it made room.
		expect((await call(scopeA, "get", { key: "/1" })).json.value).toBeNull();
		for (const key of ["/2", "/3", "/4"]) {
			expect((await call(scopeA, "get", { key })).json.value).not.toBeNull();
		}
		expect(
			Number(await redis.get(projectAccountingKeys(PROJECT_A).bytes)),
		).toBe(3 * (1000 + overhead));
	});

	it("rejects a write that cannot fit the quota", async () => {
		const limits = testLimits({ projectQuotaBytes: 2000, maxEntryBytes: 4000 });
		const { call } = createApp({ limits });
		expect(
			(await call(scopeA, "set", { key: "/a", value: "x".repeat(3000) })).json,
		).toEqual({ success: true, stored: false, reason: "quota" });
		expect(await trackedKeys(PROJECT_A)).toEqual([]);
	});

	it("never evicts another project's entries to fit the global ceiling", async () => {
		const overhead = DEFAULT_NEXTJS_CACHE_LIMITS.entryOverheadBytes;
		const limits = testLimits({ globalCeilingBytes: 2 * (1000 + overhead) });
		const { call } = createApp({ limits });
		await call(scopeA, "set", { key: "/1", value: "a".repeat(1000) });
		await call(scopeA, "set", { key: "/2", value: "a".repeat(1000) });
		expect(
			(await call(scopeB, "set", { key: "/1", value: "b".repeat(1000) })).json,
		).toEqual({ success: true, stored: false, reason: "ceiling" });
		expect(
			(await call(scopeA, "get", { key: "/1" })).json.value,
		).not.toBeNull();
		expect(
			(await call(scopeA, "get", { key: "/2" })).json.value,
		).not.toBeNull();
	});

	it("blocks writes while the global counter is missing until a sweep recomputes it", async () => {
		const { call, limits } = createApp();
		await call(scopeA, "set", { key: "/a", value: "x".repeat(100) });
		await redis.del(GLOBAL_BYTES_KEY);
		expect((await call(scopeA, "set", { key: "/b", value: "y" })).json).toEqual(
			{ success: true, stored: false, reason: "ceiling" },
		);
		expect(
			(await call(scopeA, "tags/revalidate", { tags: ["t"] })).json,
		).toEqual({ success: true, stored: false, reason: "ceiling" });

		await sweepNextjsCache(redis, limits, new Map());
		expect(Number(await redis.get(GLOBAL_BYTES_KEY))).toBe(
			100 + limits.entryOverheadBytes,
		);
		expect((await call(scopeA, "set", { key: "/b", value: "y" })).json).toEqual(
			{ success: true, stored: true },
		);
	});

	it("limits tag length and count, and counts tag records in the quota", async () => {
		const limits = testLimits({ maxTags: 3 });
		const { call } = createApp({ limits });
		expect(
			(await call(scopeA, "tags/revalidate", { tags: ["x".repeat(257)] })).json,
		).toEqual({ success: true, stored: false, reason: "tag_length" });
		expect(
			(
				await call(scopeA, "tags/revalidate", {
					tags: ["a", { tag: "b", stale: 1, expire: 2 }, "c"],
				})
			).json,
		).toEqual({ success: true, stored: true });
		// Rewriting an existing tag is not a new tag.
		expect(
			(await call(scopeA, "tags/revalidate", { tags: ["a"] })).json,
		).toEqual({ success: true, stored: true });
		expect(
			(await call(scopeA, "tags/revalidate", { tags: ["d"] })).json,
		).toEqual({ success: true, stored: false, reason: "tag_count" });

		const accounting = projectAccountingKeys(PROJECT_A);
		expect(await redis.zcard(accounting.tagIndex)).toBe(3);
		expect(Number(await redis.get(accounting.bytes))).toBeGreaterThan(
			3 * limits.entryOverheadBytes,
		);

		const tags = await call(scopeA, "tags/get", {
			tags: ["a", "b", "missing"],
		});
		expect(tags.json.tags).toEqual({
			a: { revalidatedAt: expect.any(Number) },
			b: { revalidatedAt: expect.any(Number), stale: 1, expire: 2 },
			missing: null,
		});
	});

	it("rejects a tag write that does not fit the quota and never evicts tags", async () => {
		const limits = testLimits({ projectQuotaBytes: 600 });
		const { call } = createApp({ limits });
		expect(
			(await call(scopeA, "tags/revalidate", { tags: ["a"] })).json,
		).toEqual({ success: true, stored: true });
		expect(
			(await call(scopeA, "tags/revalidate", { tags: ["b", "c"] })).json,
		).toEqual({ success: true, stored: false, reason: "quota" });
		expect(await redis.exists(tagKey(PROJECT_A, "a"))).toBe(1);
	});

	it("takes a lock once per URL and bounds locks per window", async () => {
		const limits = testLimits({ maxLocksPerWindow: 2 });
		const { call } = createApp({ limits });
		expect((await call(scopeA, "lock", { url: "/a?q=1" })).json).toEqual({
			success: true,
			acquired: true,
			token: expect.any(String),
		});
		expect((await call(scopeA, "lock", { url: "/a?q=1" })).json).toEqual({
			success: true,
			acquired: false,
		});
		expect((await call(scopeA, "lock", { url: "/a?q=2" })).json).toEqual({
			success: true,
			acquired: false,
			reason: "locks",
		});
		expect(await redis.pttl(lockWindowKey(PROJECT_A))).toBeGreaterThan(0);
	});

	it("releases a lock early only for the holder's token, and keeps the TTL as the fallback", async () => {
		const { call, limits } = createApp();
		const first = (await call(scopeA, "lock", { url: "/fast" })).json;
		expect(first.acquired).toBe(true);
		expect(typeof first.token).toBe("string");
		const held = await redis.keys("isr:{project-a}:l:*");
		expect(held).toHaveLength(1);
		const ttl = await redis.pttl(held[0]);
		expect(ttl).toBeGreaterThan(0);
		expect(ttl).toBeLessThanOrEqual(limits.lockTtlMs);

		// A wrong token, another URL or a missing token release nothing.
		expect(
			(await call(scopeA, "unlock", { url: "/fast", token: "forged" })).json,
		).toEqual({ success: true, released: false });
		expect(
			(await call(scopeA, "unlock", { url: "/other", token: first.token }))
				.json,
		).toEqual({ success: true, released: false });
		expect((await call(scopeA, "unlock", { url: "/fast" })).status).toBe(400);
		expect((await call(scopeA, "lock", { url: "/fast" })).json.acquired).toBe(
			false,
		);

		// The holder releases it, so the next revalidation can start at once
		// instead of after the lock TTL.
		expect(
			(await call(scopeA, "unlock", { url: "/fast", token: first.token })).json,
		).toEqual({ success: true, released: true });
		expect(await redis.keys("isr:{project-a}:l:*")).toHaveLength(0);
		const second = (await call(scopeA, "lock", { url: "/fast" })).json;
		expect(second.acquired).toBe(true);
		expect(second.token).not.toBe(first.token);

		// A stale holder cannot release the new holder's lock.
		expect(
			(await call(scopeA, "unlock", { url: "/fast", token: first.token })).json,
		).toEqual({ success: true, released: false });
		expect(await redis.keys("isr:{project-a}:l:*")).toHaveLength(1);

		// Another project cannot release it, even with the holder's token.
		expect(
			(await call(scopeB, "unlock", { url: "/fast", token: second.token }))
				.json,
		).toEqual({ success: true, released: false });
		expect(await redis.keys("isr:{project-a}:l:*")).toHaveLength(1);
	});

	it("refuses a deleted project's writes at once while reads use the memo", async () => {
		let active = true;
		const { call, check } = createApp({ active: () => active });
		await call(scopeA, "set", { key: "/a", value: "x" });
		await call(scopeA, "get", { key: "/a" });
		const checksBeforeRead = check.mock.calls.length;
		await call(scopeA, "get", { key: "/a" });
		expect(check.mock.calls.length).toBe(checksBeforeRead);

		active = false;
		for (const [action, body] of [
			["set", { key: "/b", value: "x" }],
			["delete", { key: "/a" }],
			["tags/revalidate", { tags: ["t"] }],
			["lock", { url: "/a" }],
		] as const) {
			const result = await call(scopeA, action, body);
			expect(result.status, action).toBe(404);
			expect(result.json.success).toBe(false);
		}
		expect(await redis.exists(tagKey(PROJECT_A, "t"))).toBe(0);
		// The failed write check also dropped the read memo.
		expect((await call(scopeA, "get", { key: "/a" })).status).toBe(404);
	});

	it("memoizes only positive scope checks and only for the configured window", async () => {
		let now = 0;
		const check = vi.fn(async () => true);
		const verify = createScopeVerifier(check, 10_000, () => now);
		await verify(scopeA, "read");
		await verify(scopeA, "read");
		expect(check).toHaveBeenCalledTimes(1);
		await verify(scopeA, "write");
		expect(check).toHaveBeenCalledTimes(2);
		now = 10_001;
		await verify(scopeA, "read");
		expect(check).toHaveBeenCalledTimes(3);
		check.mockResolvedValue(false);
		now = 30_000;
		expect(await verify(scopeA, "read")).toBe(false);
		expect(await verify(scopeA, "read")).toBe(false);
		expect(check).toHaveBeenCalledTimes(5);
	});

	describe("isolation", () => {
		it("keeps project A away from project B's entries, tags and locks, even with forged input", async () => {
			const { call, app } = createApp();
			await call(scopeB, "set", { key: "/secret", value: "b-value" });
			await call(scopeB, "tags/revalidate", { tags: ["models"] });
			expect(
				(await call(scopeB, "lock", { url: "/secret" })).json.acquired,
			).toBe(true);
			const bTag = await redis.get(tagKey(PROJECT_B, "models"));

			const forged = {
				organizationId: ORG,
				projectId: PROJECT_B,
				sourceProjectId: PROJECT_B,
				deploymentId: DEPLOYMENT_B,
				sourceDeploymentId: DEPLOYMENT_B,
				cacheId: PROJECT_B,
			};
			// Read: the same key resolves inside A's own namespace.
			expect(
				(await call(scopeA, "get", { ...forged, key: "/secret" })).json.value,
			).toBeNull();
			expect(
				(
					await call(scopeA, "get", {
						...forged,
						key: "isr:{project-b}:e:deployment-b:cache:/secret",
					})
				).json.value,
			).toBeNull();
			expect(
				(await call(scopeA, "tags/get", { ...forged, tags: ["models"] })).json
					.tags,
			).toEqual({ models: null });
			// Write and purge: B's entry and tag are untouched.
			await call(scopeA, "set", {
				...forged,
				key: "/secret",
				value: "a-value",
			});
			await call(scopeA, "delete", { ...forged, key: "/secret" });
			await call(scopeA, "tags/revalidate", { ...forged, tags: ["models"] });
			expect((await call(scopeB, "get", { key: "/secret" })).json.value).toBe(
				"b-value",
			);
			expect(await redis.get(tagKey(PROJECT_B, "models"))).toBe(bTag);
			// Lock: A's lock on the same URL is its own.
			expect(
				(await call(scopeA, "lock", { ...forged, url: "/secret" })).json
					.acquired,
			).toBe(true);
			// No A key landed in B's namespace and B's accounting is unchanged.
			const bKeys = await redis.keys("isr:{project-b}*");
			expect(bKeys.every((key) => !key.includes(DEPLOYMENT_A))).toBe(true);
			expect(await trackedKeys(PROJECT_B)).toHaveLength(2);

			// A path whose resource does not name its own project is refused.
			const mismatched = await app.request(
				`/runtime/${ORG}/${PROJECT_A}/${DEPLOYMENT_A}/nextjs-cache/${PROJECT_B}/isr/get`,
				{ method: "POST", body: JSON.stringify({ key: "/secret" }) },
			);
			expect(mismatched.status).toBe(404);
			// Malformed scope ids never reach Redis.
			const malformed = await app.request(
				`/runtime/${ORG}/${encodeURIComponent("project-b}:e")}/${DEPLOYMENT_A}/nextjs-cache/${encodeURIComponent("project-b}:e")}/isr/get`,
				{ method: "POST", body: JSON.stringify({ key: "/secret" }) },
			);
			expect(malformed.status).toBe(404);
		});

		it("checks the scope of the path it was called on", async () => {
			const { call, check } = createApp({
				active: (scope) => scope.projectId === PROJECT_A,
			});
			const result = await call(scopeB, "get", {
				key: "/secret",
				projectId: PROJECT_A,
			});
			expect(result.status).toBe(404);
			expect(check).toHaveBeenCalledWith(scopeB);
		});
	});

	describe("fail open", () => {
		it("answers a JSON miss when the store hangs past the operation timeout", async () => {
			const limits = testLimits({ operationTimeoutMs: 50 });
			const hanging = new Promise<never>(() => undefined);
			const store = {
				get: () => hanging,
				set: () => hanging,
				delete: () => hanging,
				getTags: () => hanging,
				revalidateTags: () => hanging,
				lock: () => hanging,
				unlock: () => hanging,
			} as unknown as NextjsCacheStore;
			const { call } = createApp({ limits, store });
			const started = Date.now();
			expect(await call(scopeA, "get", { key: "/a" })).toEqual({
				status: 200,
				json: { success: false, error: "timeout", value: null },
			});
			expect(await call(scopeA, "set", { key: "/a", value: "x" })).toEqual({
				status: 200,
				json: { success: false, error: "timeout", stored: false },
			});
			expect(await call(scopeA, "tags/get", { tags: ["a"] })).toEqual({
				status: 200,
				json: { success: false, error: "timeout", tags: {} },
			});
			expect(await call(scopeA, "lock", { url: "/a" })).toEqual({
				status: 200,
				json: { success: false, error: "timeout", acquired: false },
			});
			expect(await call(scopeA, "unlock", { url: "/a", token: "t" })).toEqual({
				status: 200,
				json: { success: false, error: "timeout", released: false },
			});
			expect(Date.now() - started).toBeLessThan(2000);
		});

		it("answers a miss when the scope check itself fails", async () => {
			const { call } = createApp({
				active: () => Promise.reject(new Error("database down")),
			});
			expect(await call(scopeA, "get", { key: "/a" })).toEqual({
				status: 200,
				json: { success: false, error: "unavailable", value: null },
			});
		});

		describe("with an unresponsive Redis", () => {
			let blackHole: Server;
			let port = 0;
			beforeAll(async () => {
				// Accepts connections and never answers a command.
				blackHole = createServer((socket) => {
					socket.on("data", () => undefined);
				});
				await new Promise<void>((resolve) =>
					blackHole.listen(0, "127.0.0.1", resolve),
				);
				const address = blackHole.address();
				port = typeof address === "object" && address ? address.port : 0;
			});
			afterAll(async () => {
				await new Promise<void>((resolve) => blackHole.close(() => resolve()));
			});

			it("times out each command and answers a miss", async () => {
				const limits = testLimits({ commandTimeoutMs: 100 });
				const stalled = new Redis({
					host: "127.0.0.1",
					port,
					enableReadyCheck: false,
					maxRetriesPerRequest: 1,
					commandTimeout: limits.commandTimeoutMs,
				});
				stalled.on("error", () => undefined);
				try {
					const { call } = createApp({
						limits,
						store: createNextjsCacheStore(stalled, limits),
					});
					const started = Date.now();
					expect((await call(scopeA, "get", { key: "/a" })).json).toEqual({
						success: false,
						error: "unavailable",
						value: null,
					});
					expect(
						(await call(scopeA, "set", { key: "/a", value: "x" })).json,
					).toMatchObject({ success: false, stored: false });
					expect(Date.now() - started).toBeLessThan(1500);
				} finally {
					stalled.disconnect();
				}
			});

			it("fails fast without queueing while Redis is unreachable", async () => {
				const limits = testLimits();
				const offline = new Redis({
					host: "127.0.0.1",
					port: 1,
					enableOfflineQueue: false,
					maxRetriesPerRequest: 1,
					commandTimeout: limits.commandTimeoutMs,
					retryStrategy: () => null,
				});
				offline.on("error", () => undefined);
				try {
					const { call } = createApp({
						limits,
						store: createNextjsCacheStore(offline, limits),
					});
					expect((await call(scopeA, "get", { key: "/a" })).json).toEqual({
						success: false,
						error: "unavailable",
						value: null,
					});
				} finally {
					offline.disconnect();
				}
			});
		});
	});
});

describe("emergency off switch", () => {
	it("reads NEXTJS_CACHE_DISABLED as true or 1 only", () => {
		expect(nextjsCacheDisabled({})).toBe(false);
		expect(nextjsCacheDisabled({ NEXTJS_CACHE_DISABLED: "true" })).toBe(true);
		expect(nextjsCacheDisabled({ NEXTJS_CACHE_DISABLED: " TRUE " })).toBe(true);
		expect(nextjsCacheDisabled({ NEXTJS_CACHE_DISABLED: "1" })).toBe(true);
		expect(nextjsCacheDisabled({ NEXTJS_CACHE_DISABLED: "false" })).toBe(false);
		expect(nextjsCacheDisabled({ NEXTJS_CACHE_DISABLED: "0" })).toBe(false);
	});

	it("answers every call with the fail-open shape and never touches Redis or Postgres", async () => {
		const seeded = createApp();
		expect(
			(await seeded.call(scopeA, "set", { key: "/a", value: "x" })).json,
		).toEqual({ success: true, stored: true });

		const connect = vi.fn(async () => undefined);
		const { call, check } = createApp({ disabled: true, connect });
		const cases: [string, Record<string, unknown>, Record<string, unknown>][] =
			[
				["get", { key: "/a" }, { value: null }],
				["set", { key: "/b", value: "y" }, { stored: false }],
				["delete", { key: "/a" }, {}],
				["tags/get", { tags: ["t"] }, { tags: {} }],
				["tags/revalidate", { tags: ["t"] }, { stored: false }],
				["lock", { url: "/a" }, { acquired: false }],
				["unlock", { url: "/a", token: "t" }, { released: false }],
			];
		for (const [action, body, shape] of cases) {
			expect(await call(scopeA, action, body)).toEqual({
				status: 200,
				json: { success: false, error: "disabled", ...shape },
			});
		}
		expect(check).not.toHaveBeenCalled();
		expect(connect).not.toHaveBeenCalled();
		expect(await trackedKeys(PROJECT_A)).toHaveLength(1);
		expect(await redis.exists(tagKey(PROJECT_A, "t"))).toBe(0);
	});
});

describe("sweepNextjsCache", () => {
	it("drops accounting for vanished keys, forgets empty projects and logs usage", async () => {
		const { call, limits } = createApp();
		await call(scopeA, "set", { key: "/a", value: "x".repeat(100) });
		await call(scopeA, "set", { key: "/b", value: "x".repeat(100) });
		await call(scopeB, "set", { key: "/a", value: "x".repeat(100) });
		// Simulate an eviction the scripts never saw.
		const [evicted] = await trackedKeys(PROJECT_B);
		await redis.del(evicted);
		await redis.incrby(GLOBAL_BYTES_KEY, 12345);

		const info = vi.spyOn(logger, "info");
		const previous = new Map<string, ProjectUsage>();
		const result = await sweepNextjsCache(redis, limits, previous);
		const entry = 100 + limits.entryOverheadBytes;
		expect(result).toEqual({ bytes: 2 * entry, projects: 1 });
		expect(await redis.smembers(PROJECTS_KEY)).toEqual([PROJECT_A]);
		expect(await redis.exists(projectAccountingKeys(PROJECT_B).bytes)).toBe(0);
		expect(previous.get(PROJECT_A)).toEqual({
			bytes: 2 * entry,
			entries: 2,
			tags: 0,
		});
		const usageLogs = () =>
			info.mock.calls.filter(([message]) => message === "nextjs_cache_usage");
		expect(usageLogs()).toEqual([
			[
				"nextjs_cache_usage",
				{
					event: "nextjs_cache_usage",
					projectId: PROJECT_A,
					bytes: 2 * entry,
					entries: 2,
					tags: 0,
					quotaBytes: limits.projectQuotaBytes,
				},
			],
			// The emptied project logs its drop to zero once.
			[
				"nextjs_cache_usage",
				{
					event: "nextjs_cache_usage",
					projectId: PROJECT_B,
					bytes: 0,
					entries: 0,
					tags: 0,
					quotaBytes: limits.projectQuotaBytes,
				},
			],
		]);
		// Unchanged usage is not logged again.
		await sweepNextjsCache(redis, limits, previous);
		expect(usageLogs()).toHaveLength(2);
		info.mockRestore();
	});

	it("recomputes a missing project counter from its sizes", async () => {
		const { call, limits } = createApp();
		await call(scopeA, "set", { key: "/a", value: "x".repeat(100) });
		await redis.del(projectAccountingKeys(PROJECT_A).bytes);
		expect((await call(scopeA, "set", { key: "/b", value: "y" })).json).toEqual(
			{ success: true, stored: false, reason: "quota" },
		);
		await sweepNextjsCache(redis, limits, new Map());
		expect(
			Number(await redis.get(projectAccountingKeys(PROJECT_A).bytes)),
		).toBe(100 + limits.entryOverheadBytes);
	});
});

describe("lazy connection", () => {
	it("opens no connection and runs no sweep until the first cache request", async () => {
		const limits = testLimits({ sweepIntervalMs: 20 });
		const lazy = createNextjsCacheRedis(limits);
		const sweeps = vi.spyOn(lazy, "smembers");
		const stopSweeper = startNextjsCacheSweeper(lazy, limits);
		try {
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(lazy.status).toBe("wait");
			expect(sweeps).not.toHaveBeenCalled();

			const { call } = createApp({
				limits,
				store: createNextjsCacheStore(lazy, limits),
				connect: connectOnFirstUse(lazy),
			});
			// The first request waits for the connection instead of failing.
			expect((await call(scopeA, "get", { key: "/a" })).json).toEqual({
				success: true,
				value: null,
			});
			expect(lazy.status).toBe("ready");
			await vi.waitFor(() => expect(sweeps).toHaveBeenCalled());
		} finally {
			await stopSweeper();
			lazy.disconnect();
		}
	});

	it("recomputes a missing global counter before the first request on a fresh database", async () => {
		await redis.del(GLOBAL_BYTES_KEY);
		const limits = testLimits();
		const lazy = createNextjsCacheRedis(limits);
		try {
			const { call } = createApp({
				limits,
				store: createNextjsCacheStore(lazy, limits),
				connect: connectOnFirstUse(lazy, () =>
					recomputeNextjsCacheGlobal(lazy),
				),
			});
			expect(
				(await call(scopeA, "set", { key: "/a", value: "x" })).json,
			).toEqual({ success: true, stored: true });
			expect(Number(await redis.get(GLOBAL_BYTES_KEY))).toBe(
				1 + limits.entryOverheadBytes,
			);
		} finally {
			lazy.disconnect();
		}
	});

	it("fails open when the first connection is refused", async () => {
		const limits = testLimits();
		const unreachable = new Redis({
			host: "127.0.0.1",
			port: 1,
			lazyConnect: true,
			enableOfflineQueue: false,
			maxRetriesPerRequest: 1,
			retryStrategy: () => null,
		});
		unreachable.on("error", () => undefined);
		try {
			const { call } = createApp({
				limits,
				store: createNextjsCacheStore(unreachable, limits),
				connect: connectOnFirstUse(unreachable),
			});
			expect(await call(scopeA, "get", { key: "/a" })).toEqual({
				status: 200,
				json: { success: false, error: "unavailable", value: null },
			});
		} finally {
			unreachable.disconnect();
		}
	});
});
