import { randomUUID } from "node:crypto";

import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { db, eq, tables } from "@meetploy/db";

import {
	promoteWithServingFence,
	withServingObservationLease,
} from "./serving-promotion.js";
import { servingIdentityKey } from "./serving-readiness.js";
import { testIdentity, testPolicy } from "./test-serving.js";

import type { ServingReceipt } from "./serving-evidence.js";
import type { ServingObservationLease } from "./serving-promotion.js";
import type { GatewayServingIdentity } from "./serving-readiness.js";

const policy = {
	...testPolicy,
	maximumGapMs: 2000,
	roundBudgetMs: 500,
	maximumReceiptAgeMs: 500,
	claimTtlMs: 1500,
	evidenceTtlMs: 10000,
};
let identity: GatewayServingIdentity;
const markers = new Set<string>();

function receipt(lease: ServingObservationLease): ServingReceipt {
	return {
		identityKey: servingIdentityKey(identity, policy),
		ownerToken: lease.ownerToken,
		roundId: randomUUID(),
		fence: 1,
		startedAtMs: Date.now(),
		ready: true,
		count: 4,
		firstPassedAtMs: Date.now() - 1000,
		lastPassedAtMs: Date.now(),
	};
}

function registerPromotionTests() {
	beforeAll(() => {
		const url = process.env.DATABASE_URL;
		if (
			!url ||
			!["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname)
		) {
			throw new Error("Explicit loopback test DATABASE_URL required");
		}
	});
	beforeEach(() => {
		const hostname = `fence-${randomUUID()}.example.test`;
		identity = {
			...testIdentity,
			hostname,
			servername: hostname,
			bindingId: randomUUID(),
		};
	});
	afterEach(async () => {
		for (const marker of markers) {
			await db.delete(tables.lock).where(eq(tables.lock.key, marker));
		}
		markers.clear();
	});
	describe("protected promotion on real local PostgreSQL", () => {
		it("commits a matching current owner and proof in one transaction", async () => {
			const result = await withServingObservationLease(
				identity,
				policy,
				async (lease) => {
					const marker = `${lease.resourceKey}:marker`;
					markers.add(marker);
					return await promoteWithServingFence(
						identity,
						policy,
						lease,
						receipt(lease),
						{ validate: async () => true },
						async (transaction) => {
							await transaction
								.insert(tables.lock)
								.values({ key: marker, owner: "synthetic-committed" });
							return true;
						},
					);
				},
			);
			expect(result).toBe(true);
			expect(
				await db.query.lock.findFirst({
					where: { key: { eq: [...markers][0] } },
				}),
			).toBeDefined();
		});
		it("A ready then expired/B failure/takeover cannot write from A's stale receipt", async () => {
			const validate = vi.fn(async () => true);
			const promote = vi.fn(async () => true);
			const result = await withServingObservationLease(
				identity,
				policy,
				async (ownerA) => {
					const old = receipt(ownerA);
					await db
						.update(tables.lock)
						.set({ updatedAt: new Date(0) })
						.where(eq(tables.lock.key, ownerA.resourceKey));
					await withServingObservationLease(
						identity,
						policy,
						async (ownerB) => {
							expect(ownerB.ownerToken).not.toBe(ownerA.ownerToken);
							// B owns the protected resource before resetting/failing its proof.
							return false;
						},
					);
					return await promoteWithServingFence(
						identity,
						policy,
						ownerA,
						old,
						{ validate },
						promote,
					);
				},
			);
			expect(result).toBe(false);
			expect(validate).not.toHaveBeenCalled();
			expect(promote).not.toHaveBeenCalled();
		});
		it("does not revive an expired owner even without a takeover", async () => {
			const promote = vi.fn(async () => true);
			const result = await withServingObservationLease(
				identity,
				policy,
				async (lease) => {
					await db
						.update(tables.lock)
						.set({ updatedAt: new Date(0) })
						.where(eq(tables.lock.key, lease.resourceKey));
					return await promoteWithServingFence(
						identity,
						policy,
						lease,
						receipt(lease),
						{ validate: async () => true },
						promote,
					);
				},
			);
			expect(result).toBe(false);
			expect(promote).not.toHaveBeenCalled();
		});
		it("does not execute a second observation callback without owning the claim", async () => {
			const other = vi.fn(async () => true);
			await withServingObservationLease(identity, policy, async () => {
				expect(
					await withServingObservationLease(identity, policy, other),
				).toBeNull();
			});
			expect(other).not.toHaveBeenCalled();
		});
		it("does not write after failed receipt validation", async () => {
			const promote = vi.fn(async () => true);
			const result = await withServingObservationLease(
				identity,
				policy,
				async (lease) =>
					await promoteWithServingFence(
						identity,
						policy,
						lease,
						receipt(lease),
						{ validate: async () => false },
						promote,
					),
			);
			expect(result).toBe(false);
			expect(promote).not.toHaveBeenCalled();
		});
		it("rejects a positive validation response that arrives after the proof freshness deadline", async () => {
			const shortPolicy = { ...policy, maximumReceiptAgeMs: 300 };
			const promote = vi.fn(async () => true);
			let result: boolean | null = null;
			try {
				result = await withServingObservationLease(
					identity,
					shortPolicy,
					async (lease) => {
						const old = {
							...receipt(lease),
							identityKey: servingIdentityKey(identity, shortPolicy),
							lastPassedAtMs: Date.now() - 200,
						};
						return await promoteWithServingFence(
							identity,
							shortPolicy,
							lease,
							old,
							{
								validate: async () => {
									await new Promise<void>((resolve) =>
										setTimeout(resolve, 150),
									);
									return true;
								},
							},
							promote,
						);
					},
				);
			} catch (error) {
				// PostgreSQL may enforce the same deadline before Node's timeout runs.
				const cause =
					error instanceof Error && "cause" in error ? error.cause : error;
				const message = cause instanceof Error ? cause.message : "";
				const code =
					typeof cause === "object" && cause !== null && "code" in cause
						? String(cause.code)
						: "";
				expect(
					[
						"Connection terminated unexpectedly",
						"terminating connection due to idle-in-transaction timeout",
						"Client has encountered a connection error and is not queryable",
					].includes(message) ||
						["25P03", "57014", "08006", "08003"].includes(code),
				).toBe(true);
			}
			expect(result).not.toBe(true);
			expect(promote).not.toHaveBeenCalled();
		});
		it("rejects a receipt from beyond the allowed clock-skew window before extending any budget", async () => {
			const shortPolicy = { ...policy, maximumReceiptAgeMs: 60 };
			const promote = vi.fn(async () => true);
			const result = await withServingObservationLease(
				identity,
				shortPolicy,
				async (lease) => {
					const future = {
						...receipt(lease),
						identityKey: servingIdentityKey(identity, shortPolicy),
						lastPassedAtMs: Date.now() + 5000,
					};
					return await promoteWithServingFence(
						identity,
						shortPolicy,
						lease,
						future,
						{
							validate: async () => {
								await new Promise<void>((resolve) => setTimeout(resolve, 100));
								return true;
							},
						},
						promote,
					);
				},
			);
			expect(result).toBe(false);
			expect(promote).not.toHaveBeenCalled();
		});
		it("rolls back all state/domain writes when a promotion CAS loses", async () => {
			const result = await withServingObservationLease(
				identity,
				policy,
				async (lease) => {
					const marker = `${lease.resourceKey}:rollback`;
					markers.add(marker);
					return await promoteWithServingFence(
						identity,
						policy,
						lease,
						receipt(lease),
						{ validate: async () => true },
						async (transaction) => {
							await transaction
								.insert(tables.lock)
								.values({ key: marker, owner: "must-rollback" });
							return false;
						},
					);
				},
			);
			expect(result).toBe(false);
			expect(
				await db.query.lock.findFirst({
					where: { key: { eq: [...markers][0] } },
				}),
			).toBeUndefined();
		});
	});
}
registerPromotionTests();
