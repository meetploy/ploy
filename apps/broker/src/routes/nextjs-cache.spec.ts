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

import { NextjsCacheCircuitBreaker } from "./nextjs-cache-guards.js";
import {
	DEFAULT_NEXTJS_CACHE_LIMITS,
	deploymentIndexKey,
	entryMember,
	GLOBAL_BYTES_KEY,
	GLOBAL_STALE_KEY,
	entryTtlMs,
	lockWindowKey,
	memberKey,
	PENDING_KEY,
	projectAccountingKeys,
	PROJECTS_KEY,
	resolveNextjsCacheLimits,
	SET_ENTRY_SCRIPT,
	staleKey,
	tagKey,
	nextjsCacheDisabled,
} from "./nextjs-cache-scripts.js";
import {
	connectOnFirstUse,
	createNextjsCacheRedis,
	createNextjsCacheStore,
	createScopeVerifier,
	markNextjsCacheGloballyStale,
	type NextjsCacheScope,
	type NextjsCacheStore,
} from "./nextjs-cache.js";
import {
	createApp as createAppOn,
	createTestRedis,
	DEPLOYMENT_A,
	DEPLOYMENT_B,
	ORG,
	PROJECT_A,
	PROJECT_B,
	resetTestDb,
	scopeA,
	scopeB,
	sleep,
	startFakeRedis,
	testLimits,
} from "./nextjs-cache.test-helpers.js";

const redis = createTestRedis();

const createApp = (options: Parameters<typeof createAppOn>[1] = {}) =>
	createAppOn(redis, options);

function scopeOf(projectId: string, deploymentId: string): NextjsCacheScope {
	return { organizationId: ORG, projectId, deploymentId };
}

async function trackedKeys(projectId: string): Promise<string[]> {
	return await redis.hkeys(projectAccountingKeys(projectId).sizes);
}

async function projectBytes(projectId: string): Promise<number> {
	return Number(await redis.get(projectAccountingKeys(projectId).bytes));
}

async function sizesTotal(projectId: string): Promise<number> {
	const sizes = await redis.hvals(projectAccountingKeys(projectId).sizes);
	return sizes.reduce((total, size) => total + Number(size), 0);
}

/**
 * What one entry with a value of `valueLength` bytes and its deployment are
 * charged, measured on an empty database (ids of the same length cost the
 * same).
 */
async function charges(scope: NextjsCacheScope, valueLength: number) {
	const store = createNextjsCacheStore(redis, testLimits());
	await store.set(scope, "cache", "/probe", "x".repeat(valueLength), 60);
	const sizes = await redis.hgetall(
		projectAccountingKeys(scope.projectId).sizes,
	);
	await resetTestDb(redis);
	return {
		entry: Number(sizes[entryMember(scope.deploymentId, "cache", "/probe")]),
		deployment: Number(sizes[`d:${scope.deploymentId}`]),
	};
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
			deploymentIdleMs: 24 * 60 * 60 * 1000,
			circuitFailureThreshold: 5,
			circuitOpenMs: 30_000,
			memorySampleMs: 10_000,
			maxUsedMemoryRatio: 0.7,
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
			staleBefore: 0,
		});
		expect(
			(await call(scopeA, "get", { key: "/pricing", cacheType: "fetch" })).json,
		).toEqual({ success: true, value: null, staleBefore: 0 });
	});

	it("puts a TTL on every entry, tag, marker and lock and none on accounting keys", async () => {
		const { call, limits } = createApp({ limits: testLimits({ maxTags: 1 }) });
		await call(scopeA, "set", { key: "/a", value: "x", revalidate: 60 });
		await call(scopeA, "set", { key: "/b", value: "x", revalidate: false });
		await call(scopeA, "tags/revalidate", { tags: ["models"] });
		// The second tag does not fit and raises the stale marker instead.
		await call(scopeA, "tags/revalidate", { tags: ["prices"] });
		await call(scopeA, "lock", { url: "/a?x=1" });
		await markNextjsCacheGloballyStale(redis, 1, limits);

		const keys = await redis.keys("isr:*");
		const accounting = new Set<string>([
			...Object.values(projectAccountingKeys(PROJECT_A)),
			deploymentIndexKey(PROJECT_A, DEPLOYMENT_A),
			GLOBAL_BYTES_KEY,
			PROJECTS_KEY,
		]);
		const ttlKeys = keys.filter((key) => !accounting.has(key));
		// Two entries, one tag record, the project and global markers, one
		// lock and the lock window counter.
		expect(ttlKeys).toHaveLength(7);
		expect(ttlKeys).toContain(staleKey(PROJECT_A));
		expect(ttlKeys).toContain(GLOBAL_STALE_KEY);
		for (const key of ttlKeys) {
			const ttl = await redis.pttl(key);
			expect(ttl, key).toBeGreaterThan(0);
			if (key.includes(":e:")) {
				expect(ttl).toBeLessThanOrEqual(limits.maxEntryTtlMs);
			} else if (
				key.includes(":t:") ||
				key.endsWith(":s") ||
				key === GLOBAL_STALE_KEY
			) {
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

	it("names entries and tags by short hashes, whatever their length", async () => {
		const { call } = createApp();
		await call(scopeA, "set", { key: `/${"k".repeat(4000)}`, value: "x" });
		await call(scopeA, "tags/revalidate", { tags: ["t".repeat(256)] });
		for (const key of await redis.keys("isr:{project-a}:*")) {
			expect(key.length, key).toBeLessThan(64);
		}
		for (const member of await trackedKeys(PROJECT_A)) {
			expect(member.length, member).toBeLessThan(32);
		}
	});

	it("keeps the project and global counters equal to the charged sizes", async () => {
		const { call } = createApp();
		await call(scopeA, "set", { key: "/a", value: "x".repeat(1000) });
		const first = await projectBytes(PROJECT_A);
		expect(first).toBeGreaterThan(1000);
		expect(first).toBe(await sizesTotal(PROJECT_A));
		expect(Number(await redis.get(GLOBAL_BYTES_KEY))).toBe(first);
		// Replacing an entry charges only the difference.
		await call(scopeA, "set", { key: "/a", value: "x".repeat(400) });
		const second = await projectBytes(PROJECT_A);
		expect(second).toBeLessThan(first);
		expect(second).toBe(await sizesTotal(PROJECT_A));
		// Deleting the last entry also releases its deployment's charge.
		await call(scopeA, "delete", { key: "/a" });
		expect(await projectBytes(PROJECT_A)).toBe(0);
		expect(Number(await redis.get(GLOBAL_BYTES_KEY))).toBe(0);
		expect(await trackedKeys(PROJECT_A)).toEqual([]);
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
			bytes: 1001,
		});
		warn.mockRestore();
	});

	it("enforces the entry size in Lua as well", async () => {
		const member = entryMember(DEPLOYMENT_A, "cache", "k");
		// Called directly, bypassing the Node check: the script still refuses.
		const raw = (await redis.eval(
			SET_ENTRY_SCRIPT,
			3,
			GLOBAL_BYTES_KEY,
			PROJECTS_KEY,
			memberKey(PROJECT_A, member),
			PROJECT_A,
			DEPLOYMENT_A,
			member,
			"x".repeat(1001),
			1000,
			1000,
			DEFAULT_NEXTJS_CACHE_LIMITS.projectQuotaBytes,
			DEFAULT_NEXTJS_CACHE_LIMITS.globalCeilingBytes,
			256,
			1024,
			32,
			32,
		)) as unknown[];
		expect(raw.slice(0, 2)).toEqual(["rejected", "size"]);
		expect(await redis.exists(memberKey(PROJECT_A, member))).toBe(0);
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
		const response = await app.request(
			`/runtime/${ORG}/${PROJECT_A}/${DEPLOYMENT_A}/nextjs-cache/${PROJECT_A}/isr/set`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"Content-Length": String(10 * 1024 * 1024),
				},
				body,
				// @ts-expect-error Node's fetch needs duplex for a stream body.
				duplex: "half",
			},
		);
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
		const response = await app.request(
			`/runtime/${ORG}/${PROJECT_A}/${DEPLOYMENT_A}/nextjs-cache/${PROJECT_A}/isr/set`,
			{
				method: "POST",
				body,
				// @ts-expect-error Node's fetch needs duplex for a stream body.
				duplex: "half",
			},
		);
		expect(response.status).toBe(413);
		expect(pulled).toBeLessThan(10);
	});

	it("evicts the deployment's own soonest-expiring entries to fit its quota", async () => {
		const { entry, deployment } = await charges(scopeA, 1000);
		const limits = testLimits({ projectQuotaBytes: 3 * entry + deployment });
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
		expect(await projectBytes(PROJECT_A)).toBe(3 * entry + deployment);
	});

	it("evicts other deployments' entries first, oldest-written deployment first, before its own", async () => {
		const old1 = scopeOf(PROJECT_A, "deployment-1");
		const old2 = scopeOf(PROJECT_A, "deployment-2");
		const live = scopeOf(PROJECT_A, "deployment-3");
		const { entry, deployment } = await charges(live, 1000);
		const limits = testLimits({
			projectQuotaBytes: 3 * entry + 3 * deployment,
		});
		const { call } = createApp({ limits });
		const value = "v".repeat(1000);
		// Older deployments wrote long-lived (7 d) entries first.
		await call(old1, "set", { key: "/old", value, revalidate: false });
		await call(old2, "set", { key: "/old", value, revalidate: false });
		// The live deployment's entries expire in 1 h, far sooner.
		await call(live, "set", { key: "/1", value, revalidate: 60 });
		expect(await projectBytes(PROJECT_A)).toBe(3 * entry + 3 * deployment);

		expect(
			(await call(live, "set", { key: "/2", value, revalidate: 60 })).json,
		).toEqual({ success: true, stored: true });
		// The oldest-written deployment lost its entry, not the live one's
		// soonest-expiring /1, and its now empty index was dropped.
		expect((await call(old1, "get", { key: "/old" })).json.value).toBeNull();
		expect((await call(old2, "get", { key: "/old" })).json.value).toBe(value);
		expect((await call(live, "get", { key: "/1" })).json.value).toBe(value);
		expect(
			await redis.zrange(projectAccountingKeys(PROJECT_A).deployments, 0, -1),
		).toEqual(["deployment-2", "deployment-3"]);

		await call(live, "set", { key: "/3", value, revalidate: 60 });
		expect((await call(old2, "get", { key: "/old" })).json.value).toBeNull();
		for (const key of ["/1", "/2", "/3"]) {
			expect((await call(live, "get", { key })).json.value).toBe(value);
		}
		expect(await projectBytes(PROJECT_A)).toBe(await sizesTotal(PROJECT_A));
		expect(await projectBytes(PROJECT_A)).toBeLessThanOrEqual(
			limits.projectQuotaBytes,
		);
	});

	it("rejects a write that cannot fit the quota", async () => {
		const limits = testLimits({ projectQuotaBytes: 2000, maxEntryBytes: 4000 });
		const { call } = createApp({ limits });
		expect(
			(await call(scopeA, "set", { key: "/a", value: "x".repeat(3000) })).json,
		).toEqual({ success: true, stored: false, reason: "quota" });
		expect(await trackedKeys(PROJECT_A)).toEqual([]);
	});

	it("shares the global ceiling fairly: a new project still writes its fair share and the big projects are trimmed", async () => {
		const big = ["project-1", "project-2", "project-3", "project-4"].map(
			(projectId) => scopeOf(projectId, DEPLOYMENT_A),
		);
		const newcomer = scopeOf("project-5", DEPLOYMENT_A);
		const { entry, deployment } = await charges(newcomer, 2000);
		expect(entry).toBeGreaterThan(deployment);
		const quota = 4 * entry + deployment;
		const ceiling = 4 * quota;
		const limits = testLimits({
			projectQuotaBytes: quota,
			globalCeilingBytes: ceiling,
		});
		const { call } = createApp({ limits });
		const value = "v".repeat(2000);
		for (const scope of big) {
			for (const key of ["/1", "/2", "/3", "/4"]) {
				expect((await call(scope, "set", { key, value })).json).toEqual({
					success: true,
					stored: true,
				});
			}
		}
		expect(Number(await redis.get(GLOBAL_BYTES_KEY))).toBe(ceiling);

		// Fair share: ceiling / 5 projects = 3.2 entries' worth.
		for (const key of ["/1", "/2", "/3"]) {
			expect((await call(newcomer, "set", { key, value })).json, key).toEqual({
				success: true,
				stored: true,
			});
		}
		// Beyond its fair share the newcomer is refused, not the others.
		expect((await call(newcomer, "set", { key: "/4", value })).json).toEqual({
			success: true,
			stored: false,
			reason: "ceiling",
		});

		expect(Number(await redis.get(GLOBAL_BYTES_KEY))).toBeLessThanOrEqual(
			ceiling,
		);
		// Every big project was trimmed by exactly one entry, none emptied.
		for (const scope of big) {
			expect(
				await redis.zcard(deploymentIndexKey(scope.projectId, DEPLOYMENT_A)),
				scope.projectId,
			).toBe(3);
		}
	});

	it("lets a newcomer claim its fair share near the ceiling while over-share projects keep writing", async () => {
		const mib = 1024 * 1024;
		const ceiling = 15 * mib;
		// A trim cap this low frees a sixth of one large entry per attempt, so
		// the newcomer only gets in if what its refused attempts freed stays
		// free: over-share projects must be refused near the ceiling.
		const limits = testLimits({ globalCeilingBytes: ceiling, trimLimit: 32 });
		const big = ["project-1", "project-2", "project-3", "project-4"].map(
			(projectId) => scopeOf(projectId, DEPLOYMENT_A),
		);
		const newcomer = scopeOf("project-5", DEPLOYMENT_A);
		const small = "s".repeat(800);
		const large = "L".repeat(200_000);
		const victim = await charges(big[0], small.length);
		const { entry, deployment } = await charges(newcomer, large.length);
		expect(limits.trimLimit * victim.entry).toBeLessThan(entry / 4);
		// Each refused try frees trimLimit entries that over-share projects
		// cannot take back, so this many tries free one large entry.
		const retryBudget = Math.ceil(
			(entry + deployment) / (limits.trimLimit * victim.entry),
		);
		const store = createNextjsCacheStore(redis, limits);
		const globalBytes = async () => Number(await redis.get(GLOBAL_BYTES_KEY));
		let written = 0;
		const writeSmall = async (scope: NextjsCacheScope) => {
			const result = await store.set(
				scope,
				"cache",
				`/small/${written++}`,
				small,
				60,
			);
			expect(await globalBytes()).toBeLessThanOrEqual(ceiling);
			return result;
		};

		// The four fill the cache round-robin until the ceiling refuses each.
		for (let refused = 0, turn = 0; refused < big.length; turn++) {
			const result = await writeSmall(big[turn % big.length]);
			refused = result.stored ? 0 : refused + 1;
		}
		const fair = Math.floor(ceiling / 5);
		for (const scope of big) {
			expect(await projectBytes(scope.projectId)).toBeGreaterThan(fair);
		}

		// The newcomer writes as many large entries as its fair share holds,
		// each retried up to the budget, while the four keep writing between
		// its tries.
		const attempts = Math.floor((fair - deployment) / entry);
		const competitors = { refused: 0, storedOverShare: 0 };
		let stored = 0;
		for (let attempt = 0; attempt < attempts; attempt++) {
			let storedAfter = 0;
			for (let tries = 1; tries <= retryBudget; tries++) {
				const result = await store.set(
					newcomer,
					"cache",
					`/large/${attempt}`,
					large,
					60,
				);
				expect(await globalBytes()).toBeLessThanOrEqual(ceiling);
				for (let round = 0; round < 50; round++) {
					for (const scope of big) {
						const before = await projectBytes(scope.projectId);
						const competing = await writeSmall(scope);
						if (competing.stored) {
							if (before > fair) {
								competitors.storedOverShare++;
							}
						} else {
							competitors.refused++;
							expect(competing.reason).toBe("ceiling");
						}
					}
				}
				if (result.stored) {
					storedAfter = tries;
					break;
				}
				expect(result.reason).toBe("ceiling");
			}
			expect(
				storedAfter,
				`attempt ${attempt + 1} of ${attempts} was not stored within its budget of ${retryBudget} tries`,
			).toBeGreaterThan(0);
			stored++;
		}

		expect(attempts).toBeGreaterThanOrEqual(10);
		expect(stored).toBe(attempts);
		expect(await projectBytes(newcomer.projectId)).toBeLessThanOrEqual(fair);
		expect(competitors.storedOverShare).toBe(0);
		expect(competitors.refused).toBeGreaterThan(0);
	}, 300_000);

	it.each([
		{ competitorValue: 800, newcomerValue: 1_000_000, attempts: 60 },
		{ competitorValue: 100, newcomerValue: 1024 * 1024, attempts: 10 },
	])(
		"stores a project that holds nothing within its retry budget against over-share projects at the ceiling ($competitorValue B against $newcomerValue B)",
		async ({ competitorValue, newcomerValue, attempts }) => {
			const ceiling = 30 * 1024 * 1024;
			const limits = testLimits({ globalCeilingBytes: ceiling });
			const big = ["project-1", "project-2", "project-3", "project-4"].map(
				(projectId) => scopeOf(projectId, DEPLOYMENT_A),
			);
			const newcomer = scopeOf("project-5", DEPLOYMENT_A);
			const small = "s".repeat(competitorValue);
			const large = "L".repeat(newcomerValue);
			const victim = await charges(big[0], small.length);
			const claim = await charges(newcomer, large.length);
			// Each refused try frees trimLimit entries that over-share projects
			// cannot take back, so this many tries free the newcomer's write.
			const retryBudget = Math.ceil(
				(claim.entry + claim.deployment) / (limits.trimLimit * victim.entry),
			);
			const fair = Math.floor(ceiling / 5);
			const store = createNextjsCacheStore(redis, limits);
			let written = 0;
			let newcomerWaiting = false;
			const overShare: number[] = [];
			const compete = async (count: number): Promise<number> => {
				const results = await Promise.all(
					Array.from({ length: count }, (_, index) =>
						store.set(
							big[index % big.length],
							"cache",
							`/small/${written++}`,
							small,
							60,
						),
					),
				);
				expect(Number(await redis.get(GLOBAL_BYTES_KEY))).toBeLessThanOrEqual(
					ceiling,
				);
				let stored = 0;
				for (const result of results) {
					if (!result.stored) {
						expect(result.reason).toBe("ceiling");
						continue;
					}
					stored++;
					if (newcomerWaiting && result.projectBytes > fair) {
						overShare.push(result.projectBytes);
					}
				}
				return stored;
			};
			// Without the newcomer the four share the ceiling and fill it.
			const fill = async () => {
				let stored: number;
				do {
					stored = await compete(400);
				} while (stored > 0);
			};

			await fill();
			for (const scope of big) {
				expect(await projectBytes(scope.projectId)).toBeGreaterThan(fair);
			}
			// Every attempt starts from nothing: deleting the newcomer's previous
			// entry removes it from the projects at once (no sweep), and the four
			// refill the ceiling.
			const triesTaken: number[] = [];
			let pendingWhileRefused = 0;
			for (let attempt = 0; attempt < attempts; attempt++) {
				await fill();
				expect(await redis.sismember(PROJECTS_KEY, newcomer.projectId)).toBe(0);
				expect(await redis.zscore(PENDING_KEY, newcomer.projectId)).toBeNull();
				newcomerWaiting = true;
				let storedAfter = 0;
				for (let tries = 1; tries <= retryBudget; tries++) {
					const result = await store.set(
						newcomer,
						"cache",
						"/large",
						large,
						60,
					);
					if (result.stored) {
						storedAfter = tries;
						break;
					}
					expect(result.reason).toBe("ceiling");
					if ((await redis.zscore(PENDING_KEY, newcomer.projectId)) !== null) {
						pendingWhileRefused++;
					}
					await compete(400);
				}
				newcomerWaiting = false;
				expect(
					storedAfter,
					`attempt ${attempt + 1} of ${attempts} was not stored within its budget of ${retryBudget} tries`,
				).toBeGreaterThan(0);
				triesTaken.push(storedAfter);
				await store.delete(newcomer, "cache", "/large");
			}

			expect(triesTaken).toHaveLength(attempts);
			expect(overShare).toEqual([]);
			expect(pendingWhileRefused).toBeGreaterThan(0);
		},
		600_000,
	);

	it("removes a project from the fair share as soon as its last entry is deleted", async () => {
		const store = createNextjsCacheStore(redis, testLimits());
		await store.set(scopeA, "cache", "/a", "x".repeat(100), 60);
		await store.set(scopeB, "cache", "/b", "y".repeat(100), 60);
		expect((await redis.smembers(PROJECTS_KEY)).sort()).toEqual([
			PROJECT_A,
			PROJECT_B,
		]);

		await store.delete(scopeA, "cache", "/a");
		expect(await redis.smembers(PROJECTS_KEY)).toEqual([PROJECT_B]);
		expect(await redis.keys(`isr:{${PROJECT_A}}*`)).toEqual([]);
		expect(Number(await redis.get(GLOBAL_BYTES_KEY))).toBe(
			await projectBytes(PROJECT_B),
		);
	});

	it("stops counting projects that hold no entries once their pending registration expires, without a sweep", async () => {
		const pendingTtlMs = 3000;
		const big = ["project-1", "project-2", "project-3", "project-4"].map(
			(projectId) => scopeOf(projectId, DEPLOYMENT_A),
		);
		const empties = Array.from({ length: 20 }, (_, index) =>
			scopeOf(`project-empty-${index + 1}`, DEPLOYMENT_A),
		);
		const markerOnly = Array.from({ length: 5 }, (_, index) =>
			scopeOf(`project-marker-${index + 1}`, DEPLOYMENT_A),
		);
		const small = "s".repeat(800);
		const large = "L".repeat(1_000_000);
		const victim = await charges(big[0], small.length);
		// The four fill the ceiling exactly, one fair share each.
		const perProject = Math.ceil((30 * 1024 * 1024) / 4 / victim.entry);
		const ceiling = 4 * (perProject * victim.entry + victim.deployment);
		const limits = testLimits({ globalCeilingBytes: ceiling, pendingTtlMs });
		const store = createNextjsCacheStore(redis, limits);
		const { call } = createApp({ limits });
		let written = 0;
		const write = (scope: NextjsCacheScope) =>
			store.set(scope, "cache", `/small/${written++}`, small, 60);
		for (const scope of big) {
			for (let done = 0; done < perProject; done += 500) {
				const results = await Promise.all(
					Array.from({ length: Math.min(500, perProject - done) }, () =>
						write(scope),
					),
				);
				expect(results.filter((result) => !result.stored)).toEqual([]);
			}
		}
		expect(Number(await redis.get(GLOBAL_BYTES_KEY))).toBe(ceiling);

		// Projects holding only a stale marker are members but never count.
		for (const scope of markerOnly) {
			expect(
				(await call(scope, "tags/revalidate", { tags: ["t".repeat(257)] }))
					.json,
			).toMatchObject({ stored: false, degraded: "project-stale" });
		}
		// Twenty projects each write one 1 MB entry and delete it. Those refused
		// are pending; none stays a member.
		const refused: string[] = [];
		for (const scope of empties) {
			const result = await store.set(scope, "cache", "/large", large, 60);
			if (!result.stored) {
				expect(result.reason).toBe("ceiling");
				refused.push(scope.projectId);
			}
			await store.delete(scope, "cache", "/large");
		}
		expect(refused.length).toBeGreaterThan(0);
		expect(refused.length).toBeLessThan(empties.length);
		const members = await redis.smembers(PROJECTS_KEY);
		const pending = await redis.zrange(PENDING_KEY, 0, -1);

		// While the registrations are fresh the four are over their share and
		// are held near the ceiling.
		for (const scope of big) {
			const probe = await write(scope);
			expect(probe.stored ? "stored" : probe.reason, scope.projectId).toBe(
				"ceiling",
			);
		}

		// Right after the last registration expires, the four refill.
		const scores = await redis.zrange(PENDING_KEY, 0, -1, "WITHSCORES");
		const expiry = Math.max(
			...scores.filter((_, index) => index % 2 === 1).map(Number),
		);
		const [seconds, micros] = await redis.time();
		const serverNow =
			Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
		expect(expiry - serverNow).toBeLessThanOrEqual(pendingTtlMs);
		await sleep(Math.max(0, expiry - serverNow) + 50);

		// 400 refills, each by a project with room left in its share of four.
		const refills = 400;
		const room = ceiling - Number(await redis.get(GLOBAL_BYTES_KEY));
		expect(room).toBeGreaterThanOrEqual(refills * victim.entry);
		const left = await Promise.all(
			big.map(
				async (scope) =>
					Math.floor(ceiling / big.length) -
					(await projectBytes(scope.projectId)),
			),
		);
		const writers: NextjsCacheScope[] = [];
		for (let turn = 0; writers.length < refills; turn++) {
			const index = turn % big.length;
			if (left[index] >= victim.entry) {
				left[index] -= victim.entry;
				writers.push(big[index]);
			} else if (left.every((bytes) => bytes < victim.entry)) {
				break;
			}
		}
		expect(writers).toHaveLength(refills);
		const results = await Promise.all(writers.map((scope) => write(scope)));
		expect(results.filter((result) => !result.stored)).toEqual([]);
		expect(await redis.zcard(PENDING_KEY)).toBe(0);
		expect(members.sort()).toEqual(
			[...big, ...markerOnly].map((scope) => scope.projectId).sort(),
		);
		expect(pending.sort()).toEqual([...refused].sort());
	}, 300_000);

	it("blocks entry writes while the global counter is missing until a sweep recomputes it", async () => {
		const { call, limits } = createApp({ now: () => 3000 });
		await call(scopeA, "set", { key: "/a", value: "x".repeat(100) });
		await redis.del(GLOBAL_BYTES_KEY);
		expect((await call(scopeA, "set", { key: "/b", value: "y" })).json).toEqual(
			{ success: true, stored: false, reason: "ceiling" },
		);
		// A tag write is not lost: it marks the project stale instead.
		expect(
			(await call(scopeA, "tags/revalidate", { tags: ["t"] })).json,
		).toEqual({
			success: true,
			stored: false,
			degraded: "project-stale",
			reason: "ceiling",
		});
		expect((await call(scopeA, "get", { key: "/a" })).json.staleBefore).toBe(
			3000,
		);

		await sweepNextjsCache(redis, limits, new Map());
		expect(Number(await redis.get(GLOBAL_BYTES_KEY))).toBe(
			await projectBytes(PROJECT_A),
		);
		expect((await call(scopeA, "set", { key: "/b", value: "y" })).json).toEqual(
			{ success: true, stored: true },
		);
	});

	describe("lost invalidations", () => {
		it("marks the project stale when the tag cap or the tag length refuses a tag", async () => {
			let now = 1000;
			const limits = testLimits({ maxTags: 3 });
			const { call } = createApp({ limits, now: () => now });
			// Next writes { value, lastModified } entries; the broker stores the
			// string as is.
			const lastModified = 1000;
			await call(scopeA, "set", {
				key: "/page",
				value: JSON.stringify({ value: "<p>v1</p>", lastModified }),
			});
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
				(await call(scopeA, "get", { key: "/page" })).json.staleBefore,
			).toBe(0);

			now = 2000;
			expect(
				(await call(scopeA, "tags/revalidate", { tags: ["d"] })).json,
			).toEqual({
				success: true,
				stored: false,
				degraded: "project-stale",
				reason: "tag_count",
			});
			const read = (await call(scopeA, "get", { key: "/page" })).json;
			expect(read.value).not.toBeNull();
			// lastModified < staleBefore: the entry reads as stale, never fresh.
			expect(read.staleBefore).toBe(2000);
			expect(lastModified).toBeLessThan(read.staleBefore as number);
			const tags = await call(scopeA, "tags/get", {
				tags: ["a", "b", "d"],
			});
			expect(tags.json).toEqual({
				success: true,
				tags: {
					a: { revalidatedAt: 1000 },
					b: { revalidatedAt: 1000, stale: 1, expire: 2 },
					d: null,
				},
				staleBefore: 2000,
			});

			now = 3000;
			expect(
				(await call(scopeA, "tags/revalidate", { tags: ["x".repeat(257)] }))
					.json,
			).toEqual({
				success: true,
				stored: false,
				degraded: "project-stale",
				reason: "tag_length",
			});
			expect(
				(await call(scopeA, "get", { key: "/page" })).json.staleBefore,
			).toBe(3000);
			// The marker never moves backwards.
			now = 500;
			await call(scopeA, "tags/revalidate", { tags: ["e"] });
			expect(
				(await call(scopeA, "get", { key: "/page" })).json.staleBefore,
			).toBe(3000);
			// It is charged once, in the project's own accounting.
			expect(await trackedKeys(PROJECT_A)).toContain("s");
			expect(await projectBytes(PROJECT_A)).toBe(await sizesTotal(PROJECT_A));
		});

		it("marks the project stale when the quota refuses a tag, and never evicts tags", async () => {
			const limits = testLimits({ projectQuotaBytes: 700 });
			const { call } = createApp({ limits, now: () => 4000 });
			expect(
				(await call(scopeA, "tags/revalidate", { tags: ["a"] })).json,
			).toEqual({ success: true, stored: true });
			expect(
				(await call(scopeA, "tags/revalidate", { tags: ["b", "c"] })).json,
			).toEqual({
				success: true,
				stored: false,
				degraded: "project-stale",
				reason: "quota",
			});
			expect(await redis.exists(tagKey(PROJECT_A, "a"))).toBe(1);
			expect(await redis.exists(tagKey(PROJECT_A, "b"))).toBe(0);
			expect(
				(await call(scopeA, "tags/get", { tags: ["b"] })).json.staleBefore,
			).toBe(4000);
		});

		it("reads the platform-wide marker for every project", async () => {
			const { call, limits } = createApp();
			await call(scopeA, "set", { key: "/a", value: "x" });
			expect(await markNextjsCacheGloballyStale(redis, 7000, limits)).toBe(
				7000,
			);
			expect(await markNextjsCacheGloballyStale(redis, 6000, limits)).toBe(
				7000,
			);
			expect((await call(scopeA, "get", { key: "/a" })).json).toEqual({
				success: true,
				value: "x",
				staleBefore: 7000,
			});
			expect(
				(await call(scopeB, "tags/get", { tags: ["t"] })).json.staleBefore,
			).toBe(7000);
		});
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
		it("keeps project A away from project B's entries, tags, marker and locks, even with forged input", async () => {
			const { call, app } = createApp({ limits: testLimits({ maxTags: 1 }) });
			await call(scopeB, "set", { key: "/secret", value: "b-value" });
			await call(scopeB, "tags/revalidate", { tags: ["models"] });
			expect(
				(await call(scopeB, "lock", { url: "/secret" })).json.acquired,
			).toBe(true);
			const bTag = await redis.get(tagKey(PROJECT_B, "models"));
			const bTracked = (await trackedKeys(PROJECT_B)).sort();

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
						key: memberKey(
							PROJECT_B,
							entryMember(DEPLOYMENT_B, "cache", "/secret"),
						),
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
			// A's tag cap is reached: A's own marker rises, B's does not.
			await call(scopeA, "tags/revalidate", { ...forged, tags: ["other"] });
			expect(await redis.exists(staleKey(PROJECT_A))).toBe(1);
			expect(await redis.exists(staleKey(PROJECT_B))).toBe(0);
			expect((await call(scopeB, "get", { key: "/secret" })).json).toEqual({
				success: true,
				value: "b-value",
				staleBefore: 0,
			});
			expect(await redis.get(tagKey(PROJECT_B, "models"))).toBe(bTag);
			// Lock: A's lock on the same URL is its own.
			expect(
				(await call(scopeA, "lock", { ...forged, url: "/secret" })).json
					.acquired,
			).toBe(true);
			// B's accounting is unchanged.
			expect((await trackedKeys(PROJECT_B)).sort()).toEqual(bTracked);
			expect(await projectBytes(PROJECT_B)).toBe(await sizesTotal(PROJECT_B));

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
				markStale: () => hanging,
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

		it("answers a miss when the scope check itself fails, without opening the breaker", async () => {
			const breaker = new NextjsCacheCircuitBreaker(
				testLimits({ circuitFailureThreshold: 1 }),
			);
			const { call } = createApp({
				breaker,
				active: () => Promise.reject(new Error("database down")),
			});
			expect(await call(scopeA, "get", { key: "/a" })).toEqual({
				status: 200,
				json: { success: false, error: "unavailable", value: null },
			});
			expect(breaker.state).toBe("closed");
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
		const tracked = await trackedKeys(PROJECT_A);
		const keys = await redis.dbsize();

		const connect = vi.fn(async () => undefined);
		const { call, check } = createApp({ isDisabled: () => true, connect });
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
		expect(await trackedKeys(PROJECT_A)).toEqual(tracked);
		expect(await redis.dbsize()).toBe(keys);
		expect(await redis.exists(tagKey(PROJECT_A, "t"))).toBe(0);
	});
});

describe("sweepNextjsCache", () => {
	it("drops accounting for vanished keys, forgets empty projects and logs usage", async () => {
		const { call, limits } = createApp();
		await call(scopeA, "set", { key: "/a", value: "x".repeat(100) });
		await call(scopeA, "set", { key: "/b", value: "x".repeat(100) });
		await call(scopeB, "set", { key: "/a", value: "x".repeat(100) });
		const aBytes = await projectBytes(PROJECT_A);
		// Simulate an eviction the scripts never saw.
		const evicted = (await trackedKeys(PROJECT_B)).find((member) =>
			member.startsWith("e:"),
		);
		await redis.del(memberKey(PROJECT_B, evicted ?? ""));
		await redis.incrby(GLOBAL_BYTES_KEY, 12345);

		const info = vi.spyOn(logger, "info");
		const previous = new Map<string, ProjectUsage>();
		const result = await sweepNextjsCache(redis, limits, previous);
		expect(result).toEqual({ bytes: aBytes, projects: 1 });
		expect(await redis.smembers(PROJECTS_KEY)).toEqual([PROJECT_A]);
		expect(await redis.exists(projectAccountingKeys(PROJECT_B).bytes)).toBe(0);
		expect(
			await redis.exists(deploymentIndexKey(PROJECT_B, DEPLOYMENT_B)),
		).toBe(0);
		expect(previous.get(PROJECT_A)).toEqual({
			bytes: aBytes,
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
					bytes: aBytes,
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
		const before = await projectBytes(PROJECT_A);
		await redis.del(projectAccountingKeys(PROJECT_A).bytes);
		expect((await call(scopeA, "set", { key: "/b", value: "y" })).json).toEqual(
			{ success: true, stored: false, reason: "quota" },
		);
		await sweepNextjsCache(redis, limits, new Map());
		expect(await projectBytes(PROJECT_A)).toBe(before);
	});

	it("drops a superseded deployment's entries once it sat idle, and keeps the live one", async () => {
		const { call } = createApp();
		const old = scopeOf(PROJECT_A, "deployment-1");
		const live = scopeOf(PROJECT_A, "deployment-2");
		const lone = scopeOf(PROJECT_B, "deployment-3");
		await call(old, "set", { key: "/a", value: "old" });
		await call(old, "set", { key: "/b", value: "old" });
		await call(lone, "set", { key: "/a", value: "lone" });
		await sleep(5);
		await call(live, "set", { key: "/a", value: "live" });

		// Not idle long enough yet: nothing is dropped.
		await sweepNextjsCache(
			redis,
			testLimits({ deploymentIdleMs: 60_000 }),
			new Map(),
		);
		expect((await call(old, "get", { key: "/a" })).json.value).toBe("old");

		await sleep(30);
		await sweepNextjsCache(
			redis,
			testLimits({ deploymentIdleMs: 20 }),
			new Map(),
		);
		expect((await call(old, "get", { key: "/a" })).json.value).toBeNull();
		expect((await call(old, "get", { key: "/b" })).json.value).toBeNull();
		expect(
			await redis.exists(deploymentIndexKey(PROJECT_A, "deployment-1")),
		).toBe(0);
		expect(
			await redis.zrange(projectAccountingKeys(PROJECT_A).deployments, 0, -1),
		).toEqual(["deployment-2"]);
		// The newest deployment and a project's only deployment stay, idle or not.
		expect((await call(live, "get", { key: "/a" })).json.value).toBe("live");
		expect((await call(lone, "get", { key: "/a" })).json.value).toBe("lone");
		expect(await projectBytes(PROJECT_A)).toBe(await sizesTotal(PROJECT_A));
	});

	it("deletes every key of a deleted project, accounting included, and keeps the others", async () => {
		const { call, limits } = createApp({
			limits: testLimits({ maxTags: 1 }),
		});
		for (const scope of [scopeA, scopeB]) {
			await call(scope, "set", { key: "/a", value: "x" });
			await call(scope, "tags/revalidate", { tags: ["t"] });
			// Over the tag cap: raises the project's stale marker too.
			await call(scope, "tags/revalidate", { tags: ["u"] });
		}
		expect(await redis.exists(staleKey(PROJECT_B))).toBe(1);
		const aKeys = (await redis.keys("isr:{project-a}*")).sort();

		// A failing project lookup deletes nothing.
		await sweepNextjsCache(redis, limits, new Map(), async () => {
			throw new Error("database down");
		});
		expect(await redis.keys("isr:{project-b}*")).not.toEqual([]);

		const info = vi.spyOn(logger, "info");
		const result = await sweepNextjsCache(
			redis,
			limits,
			new Map(),
			async (ids) => new Set(ids.filter((id) => id === PROJECT_A)),
		);
		expect(await redis.keys("isr:{project-b}*")).toEqual([]);
		expect((await redis.keys("isr:{project-a}*")).sort()).toEqual(aKeys);
		expect(await redis.smembers(PROJECTS_KEY)).toEqual([PROJECT_A]);
		expect(result).toEqual({
			bytes: await projectBytes(PROJECT_A),
			projects: 1,
		});
		expect(info).toHaveBeenCalledWith("nextjs_cache_project_purged", {
			event: "nextjs_cache_project_purged",
			projectId: PROJECT_B,
			removed: 2,
		});
		info.mockRestore();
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
				staleBefore: 0,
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
				await projectBytes(PROJECT_A),
			);
		} finally {
			lazy.disconnect();
		}
	});

	it("fails open when the first connection is refused", async () => {
		const limits = testLimits();
		const unreachable = createNextjsCacheRedis(limits, {
			host: "127.0.0.1",
			port: 1,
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

	it("revalidates tags after the first connect that another call started", async () => {
		const limits = testLimits();
		const lazy = createNextjsCacheRedis(limits);
		try {
			const { call } = createApp({
				limits,
				store: createNextjsCacheStore(lazy, limits),
				connect: connectOnFirstUse(lazy, () => sleep(100)),
			});
			const first = call(scopeA, "get", { key: "/a" });
			await sleep(10);
			expect(
				(
					await call(scopeA, "tags/revalidate", {
						tags: [{ tag: "during-connect" }],
					})
				).json,
			).toMatchObject({ success: true });
			await first;
		} finally {
			lazy.disconnect();
		}
	});

	it("answers at once while the first connect is pending, and opens the breaker when it outlives the timeout", async () => {
		const fake = await startFakeRedis("silent");
		const limits = testLimits({ operationTimeoutMs: 300 });
		const stalled = createNextjsCacheRedis(limits, {
			host: "127.0.0.1",
			port: fake.port,
		});
		stalled.on("error", () => undefined);
		try {
			const breaker = new NextjsCacheCircuitBreaker(limits);
			const { call } = createApp({
				limits,
				breaker,
				store: createNextjsCacheStore(stalled, limits),
				connect: connectOnFirstUse(stalled),
			});
			const first = call(scopeA, "get", { key: "/a" });
			await sleep(10);
			const started = Date.now();
			expect((await call(scopeA, "get", { key: "/b" })).json).toEqual({
				success: false,
				error: "connecting",
				value: null,
			});
			expect(Date.now() - started).toBeLessThan(50);
			expect((await first).json).toEqual({
				success: false,
				error: "timeout",
				value: null,
			});
			expect(breaker.state).toBe("open");
			expect((await call(scopeA, "get", { key: "/c" })).json.error).toBe(
				"circuit_open",
			);
		} finally {
			stalled.disconnect();
			await fake.close();
		}
	});
});
