import { db, DnsProvider as DnsProviderKind, eq, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type {
	DnsProvider,
	ProvisionZoneInput,
	ProvisionedZone,
} from "@/types.js";

/**
 * Nameserver pool (per-organization NS pairs). Every name resolves to the same
 * self-hosted resolver; handing each organization its own pair is what stops a
 * domain from being claimed in someone else's account.
 */
const NS_NAMES = [
	["ada", "bob"],
	["carl", "dana"],
	["eve", "finn"],
	["gina", "hank"],
	["iris", "jake"],
	["kate", "luke"],
	["mary", "nick"],
	["olga", "paul"],
];

function customDomain(): string {
	return process.env.CUSTOM_DOMAIN || "ploy.localtest.me";
}

function getNsPool(): string[][] {
	const domain = customDomain();

	return NS_NAMES.map((pair) => pair.map((name) => `${name}.ns.${domain}`));
}

/** Stable pool assignment, so an organization keeps its pair forever. */
function poolIndexFor(organizationId: string, poolSize: number): number {
	const hashCode = organizationId.split("").reduce((acc, char) => {
		const hash = (acc << 5) - acc + char.charCodeAt(0);
		return hash & hash;
	}, 0);

	return Math.abs(hashCode) % poolSize;
}

async function getOrAssignNameservers(
	organizationId: string,
): Promise<string[]> {
	const organization = await db.query.organization.findFirst({
		where: { id: { eq: organizationId } },
	});

	if (!organization) {
		throw new Error(`Organization not found: ${organizationId}`);
	}

	if (
		organization.assignedNameservers &&
		organization.assignedNameservers.length > 0
	) {
		return organization.assignedNameservers;
	}

	const pool = getNsPool();
	const assigned = pool[poolIndexFor(organizationId, pool.length)];

	await db
		.update(tables.organization)
		.set({ assignedNameservers: assigned })
		.where(eq(tables.organization.id, organizationId));

	logger.info("Assigned nameservers to organization", {
		organizationId,
		nameservers: assigned,
	});

	return assigned;
}

/**
 * Ploy's own resolver as the authoritative plane. There is no zone to program:
 * the resolver answers straight out of Postgres, so provisioning only hands
 * out the organization's nameserver pair and syncing is a no-op.
 */
export const selfHostedProvider: DnsProvider = {
	id: DnsProviderKind.SELF_HOSTED,

	async provisionZone({
		organizationId,
		domainId,
	}: ProvisionZoneInput): Promise<ProvisionedZone> {
		const nameservers = await getOrAssignNameservers(organizationId);

		return { zoneRef: domainId, nameservers };
	},

	async deleteZone(): Promise<void> {
		// Records live in Postgres and are removed with the domain row.
	},

	async nameservers(zoneRef: string): Promise<string[]> {
		const domain = await db.query.organizationDomain.findFirst({
			where: { id: { eq: zoneRef } },
		});

		if (!domain) {
			throw new Error(`Organization domain not found: ${zoneRef}`);
		}

		if (domain.assignedNameservers && domain.assignedNameservers.length > 0) {
			return domain.assignedNameservers;
		}

		return await getOrAssignNameservers(domain.organizationId);
	},

	async syncRecords(): Promise<void> {
		// The resolver reads the records table live, so there is nothing to push.
	},
};
