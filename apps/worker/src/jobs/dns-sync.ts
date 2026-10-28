import {
	and,
	db,
	DnsManagementMode,
	DnsProvider,
	DnsSyncStatus,
	eq,
	isNotNull,
	lt,
	ne,
	or,
	sql,
	tables,
} from "@meetploy/db";
import { syncDomainToProvider } from "@meetploy/dns";
import { logger } from "@meetploy/logger";

/** Domains reconciled per run, so one pass stays cheap. */
const SYNC_BATCH_SIZE = 25;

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

/**
 * Reconcile Ploy-managed domains whose zone is behind the records table.
 *
 * The API kicks a sync inline on every record mutation; this is the net that
 * catches the ones lost to a provider outage, a restart, or zone drift.
 * Self-hosted domains are skipped: their resolver reads the same rows live.
 */
export async function processDnsSyncJob(): Promise<void> {
	const staleBefore = new Date(Date.now() - driftSeconds() * 1000);

	const domains = await db
		.select({ id: tables.organizationDomain.id })
		.from(tables.organizationDomain)
		.where(
			and(
				eq(
					tables.organizationDomain.dnsManagementMode,
					DnsManagementMode.PLOY_MANAGED,
				),
				ne(tables.organizationDomain.dnsProvider, DnsProvider.SELF_HOSTED),
				isNotNull(tables.organizationDomain.dnsZoneRef),
				or(
					sql`${tables.organizationDomain.dnsSyncedRevision} < ${tables.organizationDomain.dnsRevision}`,
					eq(tables.organizationDomain.dnsSyncStatus, DnsSyncStatus.FAILED),
					lt(tables.organizationDomain.dnsSyncedAt, staleBefore),
				),
			),
		)
		.limit(SYNC_BATCH_SIZE);

	if (domains.length === 0) {
		return;
	}

	let synced = 0;
	let failed = 0;

	for (const domain of domains) {
		try {
			await syncDomainToProvider(domain.id);
			synced++;
		} catch (error) {
			// Status and error are already stored on the domain row; one broken
			// zone must not stall the rest of the batch.
			failed++;
			logger.warn("DNS zone sync failed", {
				domainId: domain.id,
				error: String(error),
			});
		}
	}

	logger.info("DNS zone sync run completed", {
		considered: domains.length,
		synced,
		failed,
	});
}
