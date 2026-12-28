import { and, eq, tables } from "@meetploy/db";

import { edgeResourceId } from "./certificate.js";
import { mutateServingEvidence } from "./serving-promotion.js";

import type { ServingObservationLease } from "./serving-promotion.js";
import type { PublicationAttempt } from "./serving-publication-attempt.js";
import type { ServingPolicy } from "./serving-readiness.js";

/** A permanent safety interlock, never acquired or expired as a timed lease. */
export function servingIpv6InterlockKey(hostname: string): string {
	return `worker:edge-tls-serving:${edgeResourceId(hostname)}:ipv6-required`;
}

/** Commit uncertainty before DNS I/O, so a lost owner cannot lose a received family fact. */
export async function beginServingFamilyObservation(
	hostname: string,
	lease: ServingObservationLease,
	policy: ServingPolicy,
): Promise<boolean | null> {
	return await mutateServingEvidence(lease, policy, async (transaction) => {
		await transaction
			.insert(tables.lock)
			.values({
				key: `${servingIpv6InterlockKey(hostname)}:uncertain`,
				owner: lease.ownerToken,
			})
			.onConflictDoNothing();
		return true;
	});
}

/** A closed attempt may retire only its own uncertainty; failure is never publication proof. */
export async function completeServingFamilyObservation(
	hostname: string,
	lease: ServingObservationLease,
	policy: ServingPolicy,
	attempt: PublicationAttempt,
): Promise<boolean | null> {
	if (!attempt.closed) {
		return null;
	}
	const requiresIpv6 = attempt.requiresIpv6;
	return await mutateServingEvidence(lease, policy, async (transaction) => {
		const key = servingIpv6InterlockKey(hostname);
		if (requiresIpv6) {
			await transaction
				.insert(tables.lock)
				.values({ key, owner: "ipv6" })
				.onConflictDoNothing();
		}
		await transaction
			.delete(tables.lock)
			.where(
				and(
					eq(tables.lock.key, `${key}:uncertain`),
					eq(tables.lock.owner, lease.ownerToken),
				),
			);
		const retained = await transaction.query.lock.findFirst({
			where: { key: { in: [key, `${key}:uncertain`] } },
		});
		return retained !== undefined;
	});
}
