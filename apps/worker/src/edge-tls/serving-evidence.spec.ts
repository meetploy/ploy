import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";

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

import { ServingEvidenceStore } from "./serving-evidence.js";
import { passingCells, testIdentity, testPolicy } from "./test-serving.js";

import type { ServingClaim, ServingReceipt } from "./serving-evidence.js";
import type { GatewayServingIdentity } from "./serving-readiness.js";
import type * as MeetployCache from "@meetploy/cache";

const policy = {
	...testPolicy,
	minimumSpanMs: 50,
	maximumGapMs: 2000,
	roundBudgetMs: 500,
	maximumReceiptAgeMs: 500,
	claimTtlMs: 1500,
	evidenceTtlMs: 10000,
};
let cache: typeof MeetployCache;
let store: ServingEvidenceStore;
let identity: GatewayServingIdentity;
const keys = new Set<string>();

async function complete(
	claim: ServingClaim,
	passed = true,
): Promise<ServingReceipt> {
	const now = Date.now();
	const cells = passingCells(identity);
	if (!passed) {
		cells[0] = { ...cells[0], code: "SOCKET_TIMEOUT", authorized: false };
	}
	const receipt = await store.complete(identity, claim, {
		claim,
		startedAtMs: now,
		completedAtMs: now,
		cells,
	});
	if (!receipt) {
		throw new Error("Expected a current round result");
	}
	return receipt;
}

async function start(owner = "synthetic-owner"): Promise<ServingClaim> {
	const claim = await store.begin(identity, owner);
	if (!claim) {
		throw new Error("Expected an unclaimed round");
	}
	return claim;
}

async function ready(): Promise<ServingReceipt> {
	await complete(await start());
	await complete(await start());
	await setTimeout(60);
	const receipt = await complete(await start());
	expect(receipt.ready).toBe(true);
	return receipt;
}

interface StoredState {
	identity: string;
	clock: number;
	count: number;
	ready: boolean;
	first?: number;
	last?: number;
	inflight?: { deadline: number };
}

async function patchState(change: (state: StoredState) => void) {
	const key = store.key(identity);
	const stored = await cache.redisClient.get(key);
	if (!stored) {
		throw new Error("Missing isolated fixture state");
	}
	const state = JSON.parse(stored) as StoredState;
	change(state);
	await cache.redisClient.set(
		key,
		JSON.stringify(state),
		"PX",
		policy.evidenceTtlMs,
	);
}

function registerEvidenceTests() {
	beforeAll(async () => {
		const port = process.env.PLOY_SERVING_TEST_REDIS_PORT ?? "6380";
		const password = process.env.PLOY_SERVING_TEST_REDIS_PASSWORD ?? "";
		for (const prefix of ["REDIS", "EDGE_REDIS", "REDIS_STREAMS"]) {
			vi.stubEnv(`${prefix}_HOST`, "127.0.0.1");
			vi.stubEnv(`${prefix}_PORT`, port);
			vi.stubEnv(`${prefix}_PASSWORD`, password);
		}
		cache = await import("@meetploy/cache");
		expect(cache.redisClient.options.host).toBe("127.0.0.1");
		await cache.redisClient.ping();
	});
	beforeEach(() => {
		identity = { ...testIdentity, bindingId: `synthetic-${randomUUID()}` };
		store = new ServingEvidenceStore(cache.redisClient, policy);
		keys.add(store.key(identity));
	});
	afterEach(async () => {
		for (const key of keys) {
			await cache.redisClient.del(key);
		}
		keys.clear();
	});
	afterAll(async () => {
		if (cache) {
			await Promise.all([
				cache.redisClient.quit(),
				cache.streamsRedisClient.quit(),
				cache.aiUsageRedisClient.quit(),
			]);
		}
		vi.unstubAllEnvs();
	});

	describe("atomic isolated Redis serving evidence", () => {
		it("requires round count AND observed span", async () => {
			const one = await complete(await start());
			expect(one.ready).toBe(false);
			expect(one.count).toBe(1);
			expect(await store.validate(identity, one)).toBe(false);
			await complete(await start());
			const quick = await complete(await start());
			expect(quick.ready).toBe(
				Number(quick.lastPassedAtMs) - Number(quick.firstPassedAtMs) >=
					policy.minimumSpanMs,
			);
			await setTimeout(60);
			const spaced = await complete(await start());
			expect(spaced.ready).toBe(true);
			expect(await store.validate(identity, spaced)).toBe(true);
		});
		it("resets a pass chain on any matrix failure", async () => {
			await ready();
			const failure = await complete(await start(), false);
			expect(failure.ready).toBe(false);
			expect(failure.count).toBe(0);
			expect((await complete(await start())).count).toBe(1);
		});
		it("rejects simultaneous claims, duplicates and stale completions", async () => {
			const claim = await start("A");
			expect(await store.begin(identity, "B")).toBeNull();
			await complete(claim);
			const now = Date.now();
			expect(
				await store.complete(identity, claim, {
					startedAtMs: now,
					completedAtMs: now,
					cells: passingCells(identity),
				}),
			).toBeNull();
		});
		it("expires an in-flight claim, resets evidence and fences its late result", async () => {
			await ready();
			const old = await start("A");
			await patchState((state) => {
				if (state.inflight) {
					state.inflight.deadline = 0;
				}
			});
			const replacement = await start("B");
			const now = Date.now();
			expect(
				await store.complete(identity, old, {
					startedAtMs: now,
					completedAtMs: now,
					cells: passingCells(identity),
				}),
			).toBeNull();
			expect((await complete(replacement)).count).toBe(1);
		});
		it("invalidates a ready receipt when another round begins or resets", async () => {
			const old = await ready();
			const next = await start("B");
			expect(await store.validate(identity, old)).toBe(false);
			await complete(next, false);
			expect(await store.validate(identity, old)).toBe(false);
		});
		it("resets on excessive observation gaps", async () => {
			await ready();
			await patchState((state) => {
				state.last = 0;
			});
			expect((await complete(await start())).count).toBe(1);
		});
		it("fails closed on backward Redis clock observations", async () => {
			const old = await ready();
			await patchState((state) => {
				state.clock = Date.now() + 60000;
			});
			expect(await store.validate(identity, old)).toBe(false);
		});
		it("does not trust a ready flag without the minimum observed span", async () => {
			const old = await ready();
			await patchState((state) => {
				state.first = state.last;
			});
			expect(await store.validate(identity, old)).toBe(false);
		});
		it("does not trust a corrupt ready flag without its qualifying count", async () => {
			const old = await ready();
			await patchState((state) => {
				state.count = 0;
				state.ready = true;
			});
			expect(await store.validate(identity, old)).toBe(false);
		});
		it("rejects ancient observations even when relabeled with fresh claim metadata", async () => {
			const old = {
				startedAtMs: 1,
				completedAtMs: 2,
				cells: passingCells(identity),
			};
			let result: ServingReceipt | null = null;
			for (let index = 0; index < 3; index++) {
				const claim = await start();
				result = await store.complete(identity, claim, { ...old, claim });
				if (index < 2) {
					await setTimeout(30);
				}
			}
			expect(result?.ready).toBe(false);
			expect(result?.count).toBe(0);
		});
		it("does not count an observation from another claim", async () => {
			const old = await start();
			const now = Date.now();
			const observed = {
				claim: old,
				startedAtMs: now,
				completedAtMs: now,
				cells: passingCells(identity),
			};
			await store.complete(identity, old, observed);
			const current = await start();
			const result = await store.complete(identity, current, observed);
			expect(result?.count).toBe(0);
			expect(result?.ready).toBe(false);
		});
		it("rejects a retimed receipt even when its IDs and fence still match", async () => {
			const old = await ready();
			expect(
				await store.validate(identity, {
					...old,
					lastPassedAtMs: Number(old.lastPassedAtMs) + 5000,
				}),
			).toBe(false);
		});
		it("fails closed on expired/missing evidence and a changed generation", async () => {
			const old = await ready();
			expect(
				await store.validate({ ...identity, storageGeneration: "2" }, old),
			).toBe(false);
			await cache.redisClient.del(store.key(identity));
			expect(await store.validate(identity, old)).toBe(false);
		});
	});
}
registerEvidenceTests();
