import { performance } from "node:perf_hooks";

import {
	acquireLock,
	and,
	db,
	eq,
	releaseLock,
	sql,
	tables,
} from "@meetploy/db";

import { edgeResourceId } from "./certificate.js";
import {
	servingIdentityKey,
	validateServingPolicy,
} from "./serving-readiness.js";

import type {
	ServingEvidenceStore,
	ServingReceipt,
} from "./serving-evidence.js";
import type {
	GatewayServingIdentity,
	ServingPolicy,
} from "./serving-readiness.js";

export interface ServingObservationLease {
	readonly resourceKey: string;
	readonly ownerToken: string;
	readonly ttlMs: number;
}
export type ServingPromotionTransaction = Parameters<
	Parameters<typeof db.transaction>[0]
>[0];

function protectedKey(identity: GatewayServingIdentity): string {
	// Generations/bindings/policies of one hostname share the same protected resource.
	return `worker:edge-tls-serving:${edgeResourceId(identity.hostname)}:lock`;
}

/** Every observation/reset must run inside this claim, not just final promotion. */
export async function withServingObservationLease<T>(
	identity: GatewayServingIdentity,
	policy: ServingPolicy,
	observe: (lease: ServingObservationLease) => Promise<T>,
): Promise<T | null> {
	servingIdentityKey(identity, policy);
	const resourceKey = protectedKey(identity);
	const ownerToken = await acquireLock(resourceKey, policy.claimTtlMs / 60000);
	if (!ownerToken) {
		return null;
	}
	try {
		return await observe(
			Object.freeze({ resourceKey, ownerToken, ttlMs: policy.claimTtlMs }),
		);
	} finally {
		await releaseLock(resourceKey, ownerToken);
	}
}

async function validateWithinBudget(
	validate: () => Promise<boolean>,
	budgetMs: number,
): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			validate(),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() =>
						reject(
							new ServingPromotionConflict(
								"Serving receipt validation timed out",
							),
						),
					budgetMs,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Redis proof alone is not a fence: lock/check the live DB owner in the promotion transaction. */
export async function promoteWithServingFence(
	identity: GatewayServingIdentity,
	policy: ServingPolicy,
	lease: ServingObservationLease,
	receipt: ServingReceipt,
	evidence: Pick<ServingEvidenceStore, "validate">,
	promote: (transaction: ServingPromotionTransaction) => Promise<boolean>,
): Promise<boolean> {
	validateServingPolicy(policy);
	if (
		!receipt.ready ||
		receipt.ownerToken !== lease.ownerToken ||
		receipt.identityKey !== servingIdentityKey(identity, policy) ||
		lease.resourceKey !== protectedKey(identity) ||
		lease.ttlMs !== policy.claimTtlMs ||
		!Number.isSafeInteger(receipt.lastPassedAtMs)
	) {
		return false;
	}
	const deadlineMs =
		Number(receipt.lastPassedAtMs) +
		policy.maximumReceiptAgeMs -
		policy.maximumClockSkewMs;
	const enteredWallMs = Date.now();
	const enteredMonotonicMs = performance.now();
	const initialRemainingMs = deadlineMs - enteredWallMs;
	const remainingMs = () =>
		Math.floor(
			Math.min(
				deadlineMs - Date.now(),
				initialRemainingMs - (performance.now() - enteredMonotonicMs),
			),
		);
	if (remainingMs() <= 0) {
		return false;
	}
	const enforceCurrentProof = async (
		transaction: ServingPromotionTransaction,
	) => {
		const remaining = remainingMs();
		if (remaining <= 0) {
			throw new ServingPromotionConflict("Serving proof expired");
		}
		const current = await transaction.execute<{ fresh: boolean }>(
			sql`select clock_timestamp() < to_timestamp(${deadlineMs}::double precision / 1000) as fresh`,
		);
		if (!current.rows[0]?.fresh || remainingMs() <= 0) {
			throw new ServingPromotionConflict(
				"Serving proof expired at protected DB decision",
			);
		}
		await transaction.execute(
			sql`select set_config('statement_timeout', ${String(Math.max(1, remainingMs()))}, true), set_config('idle_in_transaction_session_timeout', ${String(Math.max(1, remainingMs()))}, true)`,
		);
	};
	try {
		return await db.transaction(async (transaction) => {
			await enforceCurrentProof(transaction);
			const fenced = await transaction
				.update(tables.lock)
				.set({ updatedAt: sql`clock_timestamp()` })
				.where(
					and(
						eq(tables.lock.key, lease.resourceKey),
						eq(tables.lock.owner, lease.ownerToken),
						sql`${tables.lock.updatedAt} > clock_timestamp() - (${lease.ttlMs}::double precision * interval '1 millisecond')`,
						sql`clock_timestamp() < to_timestamp(${deadlineMs}::double precision / 1000)`,
					),
				)
				.returning({ id: tables.lock.id });
			if (fenced.length !== 1) {
				return false;
			}
			if (
				!(await validateWithinBudget(
					() => evidence.validate(identity, receipt),
					remainingMs(),
				))
			) {
				return false;
			}
			await enforceCurrentProof(transaction);
			if (!(await promote(transaction))) {
				throw new ServingPromotionConflict();
			}
			await enforceCurrentProof(transaction);
			return true;
		});
	} catch (error) {
		if (error instanceof ServingPromotionConflict) {
			return false;
		}
		throw error;
	}
}
class ServingPromotionConflict extends Error {}
