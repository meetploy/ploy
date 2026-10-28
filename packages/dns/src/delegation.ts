import dns from "dns/promises";

import { db, DomainVerificationStatus, eq, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { queueDomainSync } from "./sync.js";

type OrganizationDomainRow = typeof tables.organizationDomain.$inferSelect;

export type DelegationCheck =
	| { status: "verified"; domain: OrganizationDomainRow; nameservers: string[] }
	| { status: "mismatch"; nameservers: string[] }
	| { status: "unresolved" };

export function normalizeNameserver(nameserver: string): string {
	return nameserver.toLowerCase().replace(/\.$/, "");
}

/**
 * Check that a domain is delegated to every nameserver Ploy assigned it, and
 * mark it verified when it is. Verification is what turns on TLS and routing,
 * and the zone is synced straight away so it serves the records configured
 * while the domain still pointed elsewhere.
 */
export async function verifyDelegation(
	domain: Pick<OrganizationDomainRow, "id" | "domain">,
	expectedNameservers: string[],
): Promise<DelegationCheck> {
	const expected = expectedNameservers.map(normalizeNameserver);

	let nameservers: string[];
	try {
		nameservers = (await dns.resolveNs(domain.domain)).map(normalizeNameserver);
	} catch (error) {
		logger.debug("DNS NS lookup failed", { domain: domain.domain, error });
		await markChecked(domain.id);

		return { status: "unresolved" };
	}

	const delegated =
		expected.length > 0 && expected.every((ns) => nameservers.includes(ns));

	if (!delegated) {
		await markChecked(domain.id);

		return { status: "mismatch", nameservers };
	}

	const now = new Date();
	const [updated] = await db
		.update(tables.organizationDomain)
		.set({
			nsVerified: true,
			nsVerifiedAt: now,
			nsCheckedAt: now,
			verificationStatus: DomainVerificationStatus.VERIFIED,
			verifiedAt: now,
		})
		.where(eq(tables.organizationDomain.id, domain.id))
		.returning();

	queueDomainSync(domain.id);

	logger.info("NS verification successful", {
		domainId: domain.id,
		domain: domain.domain,
		nameservers,
	});

	return { status: "verified", domain: updated, nameservers };
}

async function markChecked(domainId: string): Promise<void> {
	await db
		.update(tables.organizationDomain)
		.set({ nsCheckedAt: new Date() })
		.where(eq(tables.organizationDomain.id, domainId));
}
