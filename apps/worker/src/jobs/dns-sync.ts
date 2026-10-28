import {
	db,
	DnsManagementMode,
	DnsProvider,
	DnsSyncStatus,
	sql,
} from "@meetploy/db";
import { syncDomainToProvider, verifyDelegation } from "@meetploy/dns";
import { logger } from "@meetploy/logger";

import type { tables } from "@meetploy/db";

/** Domains reconciled per run, so one pass stays cheap. */
const SYNC_BATCH_SIZE = 25;

/** Undelegated domains whose nameservers are checked per run. */
const NS_CHECK_BATCH_SIZE = 50;

/**
 * How long a synced zone is trusted before it is reconciled again. Catches
 * drift from manual zone edits and refreshes flattened apex records whose
 * upstream addresses moved.
 */
function driftSeconds(): number {
	return process.env.DNS_SYNC_DRIFT_SECONDS
		? Number(process.env.DNS_SYNC_DRIFT_SECONDS)
		: 3600;
}

function behindRevision(domain: typeof tables.organizationDomain) {
	return sql`${domain.dnsSyncedRevision} < ${domain.dnsRevision}`;
}

/**
 * Ploy-managed domains whose zone needs a sync, most urgent first: domains
 * behind on a record change, then the ones synced longest ago. Failed domains
 * wait out their backoff. Self-hosted domains only need their status settled,
 * since their resolver reads the records live and cannot drift.
 */
export async function selectDomainsToSync(
	limit = SYNC_BATCH_SIZE,
): Promise<string[]> {
	const staleBefore = new Date(Date.now() - driftSeconds() * 1000);

	const domains = await db.query.organizationDomain.findMany({
		columns: { id: true },
		where: {
			dnsManagementMode: DnsManagementMode.PLOY_MANAGED,
			dnsZoneRef: { isNotNull: true },
			AND: [
				{
					OR: [
						{ dnsSyncRetryAt: { isNull: true } },
						{ dnsSyncRetryAt: { lte: new Date() } },
					],
				},
				{
					OR: [
						{ RAW: behindRevision },
						{
							dnsSyncStatus: {
								in: [DnsSyncStatus.PENDING, DnsSyncStatus.FAILED],
							},
						},
						{
							dnsProvider: { ne: DnsProvider.SELF_HOSTED },
							OR: [
								{ dnsSyncedAt: { isNull: true } },
								{ dnsSyncedAt: { lt: staleBefore } },
							],
						},
					],
				},
			],
		},
		orderBy: (domain) => [
			sql`${behindRevision(domain)} desc`,
			sql`${domain.dnsSyncedAt} asc nulls first`,
		],
		limit,
	});

	return domains.map((domain) => domain.id);
}

/**
 * Reconcile Ploy-managed domains whose zone is behind the records table.
 *
 * The API kicks a sync inline on every record mutation; this is the net that
 * catches the ones lost to a provider outage, a restart, or zone drift.
 */
export async function processDnsSyncJob(): Promise<void> {
	const domainIds = await selectDomainsToSync();

	if (domainIds.length === 0) {
		return;
	}

	let synced = 0;
	let failed = 0;

	for (const domainId of domainIds) {
		try {
			await syncDomainToProvider(domainId);
			synced++;
		} catch (error) {
			// Status, error and backoff are already stored on the domain row; one
			// broken zone must not stall the rest of the batch.
			failed++;
			logger.warn("DNS zone sync failed", {
				domainId,
				error: String(error),
			});
		}
	}

	logger.info("DNS zone sync run completed", {
		considered: domainIds.length,
		synced,
		failed,
	});
}

/**
 * Managed-zone domains still waiting for their nameserver switch, checked
 * longest ago first. Self-hosted domains are left out: the resolver verifies
 * those itself when the first query arrives.
 */
export async function selectDomainsAwaitingDelegation(
	limit = NS_CHECK_BATCH_SIZE,
) {
	return await db.query.organizationDomain.findMany({
		columns: { id: true, domain: true, assignedNameservers: true },
		where: {
			dnsManagementMode: DnsManagementMode.PLOY_MANAGED,
			dnsProvider: { ne: DnsProvider.SELF_HOSTED },
			nsVerified: false,
			dnsZoneRef: { isNotNull: true },
			RAW: (domain) => sql`cardinality(${domain.assignedNameservers}) > 0`,
		},
		orderBy: (domain, { asc }) => [
			sql`${domain.nsCheckedAt} asc nulls first`,
			asc(domain.createdAt),
		],
		limit,
	});
}

/**
 * Verify managed-zone domains whose registrar now points at their zone, so
 * TLS and routing turn on without the owner clicking Verify.
 */
export async function processDnsDelegationJob(): Promise<void> {
	const domains = await selectDomainsAwaitingDelegation();

	let verified = 0;

	for (const domain of domains) {
		try {
			const check = await verifyDelegation(
				domain,
				domain.assignedNameservers ?? [],
			);
			if (check.status === "verified") {
				verified++;
			}
		} catch (error) {
			logger.warn("Nameserver check failed", {
				domainId: domain.id,
				error: String(error),
			});
		}
	}

	if (domains.length > 0) {
		logger.info("Nameserver check run completed", {
			considered: domains.length,
			verified,
		});
	}
}
