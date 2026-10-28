import {
	acquireLock,
	db,
	DnsManagementMode,
	DnsSyncStatus,
	eq,
	releaseLock,
	sql,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { getDnsProvider } from "./registry.js";
import { DnsProviderError } from "./types.js";

import type { DesiredRecord } from "./types.js";

/** Sync errors are stored for the dashboard, so keep them short and safe. */
const MAX_SYNC_ERROR_CHARS = 500;

/** Syncs one lock holder runs back to back to catch revisions queued meanwhile. */
const MAX_SYNC_PASSES = 3;

/** Failed syncs back off exponentially from this delay up to the cap. */
export const SYNC_RETRY_BASE_SECONDS = 30;
export const SYNC_RETRY_MAX_SECONDS = 3600;

const domainTable = tables.organizationDomain;

function syncError(error: unknown): string {
	const message =
		error instanceof DnsProviderError
			? error.message
			: "DNS sync failed. Ploy will retry automatically.";

	return message.slice(0, MAX_SYNC_ERROR_CHARS);
}

function lockKey(domainId: string): string {
	return `dns-sync:${domainId}`;
}

/**
 * Push the domain's current records once. Returns false when a newer revision
 * was queued while this pass ran, so the caller should go again.
 */
async function syncOnce(domainId: string): Promise<boolean> {
	const domain = await db.query.organizationDomain.findFirst({
		where: { id: { eq: domainId } },
	});

	if (
		!domain ||
		domain.dnsManagementMode !== DnsManagementMode.PLOY_MANAGED ||
		!domain.dnsZoneRef
	) {
		return true;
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
	} catch (error) {
		logger.warn("DNS zone sync failed", {
			domainId,
			error: String(error),
		});

		await db
			.update(domainTable)
			.set({
				dnsSyncStatus: DnsSyncStatus.FAILED,
				dnsSyncError: syncError(error),
				dnsSyncAttempts: sql`${domainTable.dnsSyncAttempts} + 1`,
				dnsSyncRetryAt: sql`now() + make_interval(secs => least(${SYNC_RETRY_BASE_SECONDS} * power(2, ${domainTable.dnsSyncAttempts}), ${SYNC_RETRY_MAX_SECONDS}))`,
			})
			.where(eq(domainTable.id, domainId));

		throw error;
	}

	// Only the newest revision may report SYNCED, and an older pass never
	// lowers the synced revision a newer one already wrote.
	const [updated] = await db
		.update(domainTable)
		.set({
			dnsSyncStatus: sql`case when ${domainTable.dnsRevision} <= ${revision} then ${DnsSyncStatus.SYNCED}::dns_sync_status else ${domainTable.dnsSyncStatus} end`,
			dnsSyncedRevision: sql`greatest(${domainTable.dnsSyncedRevision}, ${revision})`,
			dnsSyncedAt: new Date(),
			dnsSyncError: null,
			dnsSyncAttempts: 0,
			dnsSyncRetryAt: null,
		})
		.where(eq(domainTable.id, domainId))
		.returning({ dnsRevision: domainTable.dnsRevision });

	return !updated || updated.dnsRevision <= revision;
}

/**
 * Reconcile a Ploy-managed domain's records into its authoritative zone.
 *
 * Postgres is the source of truth: the desired record set is read from it and
 * pushed to whichever provider owns the domain's zone. For the self-hosted
 * resolver this is a no-op, because it reads the same rows live.
 *
 * One sync per domain runs at a time. A caller that finds the domain locked
 * returns at once: the holder re-reads the revision when it finishes and runs
 * again if it moved, and the worker picks up anything still behind.
 */
export async function syncDomainToProvider(domainId: string): Promise<void> {
	const owner = await acquireLock(lockKey(domainId));
	if (!owner) {
		logger.debug("DNS sync already running for domain", { domainId });
		return;
	}

	try {
		for (let pass = 0; pass < MAX_SYNC_PASSES; pass++) {
			if (await syncOnce(domainId)) {
				return;
			}
		}
	} finally {
		await releaseLock(lockKey(domainId), owner);
	}
}

/**
 * Mark a domain's records as changed and reconcile in the background.
 *
 * Mutations stay fast and never fail on a provider outage; the worker's
 * dns-sync job retries anything this attempt loses. A fresh change also lifts
 * any failure backoff, so the edit is tried straight away.
 */
export function queueDomainSync(domainId: string): void {
	db.update(domainTable)
		.set({
			dnsRevision: sql`${domainTable.dnsRevision} + 1`,
			dnsSyncStatus: DnsSyncStatus.PENDING,
			dnsSyncRetryAt: null,
		})
		.where(eq(domainTable.id, domainId))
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
