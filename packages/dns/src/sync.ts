import {
	db,
	DnsManagementMode,
	DnsSyncStatus,
	eq,
	sql,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { getDnsProvider } from "./registry.js";

import type { DesiredRecord } from "./types.js";

/** Sync errors are stored for the dashboard, so keep them short and safe. */
const MAX_SYNC_ERROR_CHARS = 500;

function syncError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);

	return message.slice(0, MAX_SYNC_ERROR_CHARS);
}

/**
 * Reconcile a Ploy-managed domain's records into its authoritative zone.
 *
 * Postgres is the source of truth: the desired record set is read from it and
 * pushed to whichever provider owns the domain's zone. For the self-hosted
 * resolver this is a no-op, because it reads the same rows live.
 */
export async function syncDomainToProvider(domainId: string): Promise<void> {
	const domain = await db.query.organizationDomain.findFirst({
		where: { id: { eq: domainId } },
	});

	if (!domain) {
		return;
	}

	if (
		domain.dnsManagementMode !== DnsManagementMode.PLOY_MANAGED ||
		!domain.dnsZoneRef
	) {
		return;
	}

	const revision = domain.dnsRevision;
	const records = await db.query.dnsRecord.findMany({
		where: { organizationDomainId: { eq: domainId } },
	});

	const desired: DesiredRecord[] = records.map((record) => ({
		name: record.name,
		type: record.type,
		content: record.content,
		ttl: record.ttl,
		priority: record.priority,
		flattenCname: record.flattenCname,
	}));

	try {
		await getDnsProvider(domain.dnsProvider).syncRecords({
			zoneRef: domain.dnsZoneRef,
			domain: domain.domain,
			records: desired,
		});

		await db
			.update(tables.organizationDomain)
			.set({
				dnsSyncStatus: DnsSyncStatus.SYNCED,
				dnsSyncedRevision: revision,
				dnsSyncedAt: new Date(),
				dnsSyncError: null,
			})
			.where(eq(tables.organizationDomain.id, domainId));
	} catch (error) {
		await db
			.update(tables.organizationDomain)
			.set({
				dnsSyncStatus: DnsSyncStatus.FAILED,
				dnsSyncError: syncError(error),
			})
			.where(eq(tables.organizationDomain.id, domainId));

		throw error;
	}
}

/**
 * Mark a domain's records as changed and reconcile in the background.
 *
 * Mutations stay fast and never fail on a provider outage; the worker's
 * dns-sync job retries anything this attempt loses.
 */
export function queueDomainSync(domainId: string): void {
	db.update(tables.organizationDomain)
		.set({
			dnsRevision: sql`${tables.organizationDomain.dnsRevision} + 1`,
			dnsSyncStatus: DnsSyncStatus.PENDING,
		})
		.where(eq(tables.organizationDomain.id, domainId))
		.then(async () => {
			await syncDomainToProvider(domainId);
		})
		.catch((error: unknown) => {
			logger.warn("Deferred DNS sync failed, worker will retry", {
				domainId,
				error: String(error),
			});
		});
}
