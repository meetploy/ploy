import { invalidateSWRCache } from "@meetploy/cache";
import {
	and,
	db,
	EdgeCertificateState,
	eq,
	listEdgeHostnames,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { latestCertificateObjects } from "./caddy-storage.js";
import {
	edgeResourceId,
	inspectCertificate,
	PRIMARY_MAP_ENTRY_ID,
} from "./certificate.js";
import { forEachWithConcurrency } from "./concurrency.js";
import { getEdgeTlsConfig, platformHostnames } from "./config.js";
import { createEdgeTlsGcp } from "./gcp.js";

import type { CertificateObject } from "./caddy-storage.js";
import type { EdgeTlsConfig } from "./config.js";
import type { EdgeTlsGcp, MapEntry } from "./gcp.js";

const CONCURRENCY = 4;
const EXPIRY_WARNING_MS = 14 * 24 * 60 * 60 * 1000;
const EXPIRY_REPORT_INTERVAL_MS = 60 * 60 * 1000;
// Google propagates a new map entry in 2-6 minutes.
const MAP_ENTRY_ACTIVATION_TIMEOUT_MS = 30 * 60 * 1000;

let lastExpiryReportAt = 0;
let lastQuotaReportAt = 0;
let lastUnservedReportAt = 0;
const QUOTA_WARNING_RATIO = 0.8;

interface DesiredHostname {
	hostname: string;
	customDomainId?: string;
	platform: boolean;
}

type EdgeCertificateRow = typeof tables.edgeCertificate.$inferSelect;

export interface EdgeSyncResult {
	uploaded: number;
	unchanged: number;
	missingInStorage: number;
	failed: number;
	removed: number;
}

let gcpClient: EdgeTlsGcp | null = null;

function getGcp(config: EdgeTlsConfig): EdgeTlsGcp {
	gcpClient ??= createEdgeTlsGcp({
		project: config.gcpProject,
		certificateMap: config.certificateMap,
	});
	return gcpClient;
}

async function desiredHostnames(
	config: EdgeTlsConfig,
): Promise<DesiredHostname[]> {
	const customer = await listEdgeHostnames();
	return [
		...platformHostnames(config).map((hostname) => ({
			hostname,
			platform: true,
		})),
		...customer.map((entry) => ({
			hostname: entry.hostname,
			customDomainId: entry.customDomainId,
			platform: false,
		})),
	];
}

async function ensureRows(
	desired: DesiredHostname[],
	rows: Map<string, EdgeCertificateRow>,
	now: Date,
): Promise<void> {
	const missing = desired.filter((entry) => !rows.has(entry.hostname));
	if (missing.length === 0) {
		return;
	}

	await db
		.insert(tables.edgeCertificate)
		.values(
			missing.map((entry) =>
				entry.platform
					? // Caddy manages the platform certificates proactively over DNS-01,
						// so they skip the DNS check and the sweep.
						{
							hostname: entry.hostname,
							state: EdgeCertificateState.ISSUING,
							dnsPointsToEdge: true,
						}
					: { hostname: entry.hostname, nextDnsCheckAt: now },
			),
		)
		.onConflictDoNothing();

	// Re-read instead of using RETURNING: a row inserted concurrently by the
	// API's check endpoint is skipped by the conflict clause but must still be
	// known here, or its hostname would be treated as never synced.
	const inserted = await db.query.edgeCertificate.findMany({
		where: { hostname: { in: missing.map((entry) => entry.hostname) } },
	});
	for (const row of inserted) {
		rows.set(row.hostname, row);
	}
}

async function markCustomDomainVerified(
	customDomainId: string,
	hostname: string,
): Promise<void> {
	const updated = await db
		.update(tables.customDomain)
		.set({ verified: true, verifiedAt: new Date() })
		.where(
			and(
				eq(tables.customDomain.id, customDomainId),
				eq(tables.customDomain.verified, false),
			),
		)
		.returning({ id: tables.customDomain.id });

	if (updated.length > 0) {
		await invalidateSWRCache(`deployment-resolver-target:${hostname}`);
		logger.info("Custom domain verified by edge certificate", {
			customDomainId,
			domain: hostname,
		});
	}
}

interface SyncContext {
	config: EdgeTlsConfig;
	gcp: EdgeTlsGcp;
	certificateIds: Set<string>;
	entriesByHostname: Map<string, MapEntry>;
	hasPrimaryEntry: boolean;
	uploadBudget: number;
	result: EdgeSyncResult;
	now: Date;
}

async function syncHostname(
	context: SyncContext,
	entry: DesiredHostname,
	row: EdgeCertificateRow | undefined,
	object: CertificateObject,
): Promise<void> {
	const { config, gcp, result } = context;
	const id = edgeResourceId(entry.hostname);
	const certificateExists = context.certificateIds.has(id);
	const storageChanged = row?.storageGeneration !== object.generation;
	const mapEntry = context.entriesByHostname.get(entry.hostname);
	const entryExists = mapEntry !== undefined;
	const isWildcardPlatform = entry.hostname === `*.${config.platformDomain}`;
	const needsPrimary = isWildcardPlatform && !context.hasPrimaryEntry;

	if (
		certificateExists &&
		!storageChanged &&
		entryExists &&
		!needsPrimary &&
		row?.state === EdgeCertificateState.SYNCED &&
		!row.removalRequestedAt
	) {
		result.unchanged++;
		return;
	}

	let fingerprintSha256 = row?.fingerprintSha256 ?? null;
	let notAfter = row?.notAfter ?? null;

	if (!certificateExists || storageChanged) {
		if (context.uploadBudget <= 0) {
			return;
		}
		context.uploadBudget--;

		const [pemCertificate, pemPrivateKey] = await Promise.all([
			gcp.downloadObject(config.storageBucket, object.certificateName),
			gcp.downloadObject(config.storageBucket, object.keyName),
		]);
		const inspected = inspectCertificate(
			pemCertificate,
			pemPrivateKey,
			entry.hostname,
			context.now,
		);

		if (!certificateExists) {
			await gcp.createCertificate(
				id,
				entry.hostname,
				pemCertificate,
				pemPrivateKey,
			);
			context.certificateIds.add(id);
		} else if (inspected.fingerprintSha256 !== row?.fingerprintSha256) {
			// Same SANs, so the map entry keeps pointing at the same resource.
			await gcp.updateCertificate(id, pemCertificate, pemPrivateKey);
		}
		fingerprintSha256 = inspected.fingerprintSha256;
		notAfter = inspected.notAfter;
		result.uploaded++;
	}

	if (!entryExists) {
		await gcp.createMapEntry(id, { hostname: entry.hostname }, id);
	}
	if (needsPrimary) {
		// Unknown SNI (and clients without SNI) get the platform wildcard.
		await gcp.createMapEntry(PRIMARY_MAP_ENTRY_ID, { primary: true }, id);
		context.hasPrimaryEntry = true;
	}

	// A new map entry stays PENDING for minutes while Google propagates it, and
	// until it is ACTIVE the Gateway serves the PRIMARY certificate for the
	// hostname. A renewal patches the certificate behind an entry that already
	// serves, so a synced hostname stays synced.
	const served =
		mapEntry?.state === "ACTIVE" ||
		(entryExists && row?.state === EdgeCertificateState.SYNCED);
	const pendingSince = served ? null : (mapEntry?.createdAt ?? null);
	const pendingTooLong =
		pendingSince !== null &&
		context.now.getTime() - pendingSince.getTime() >
			MAP_ENTRY_ACTIVATION_TIMEOUT_MS;

	await db
		.update(tables.edgeCertificate)
		.set({
			state: served
				? EdgeCertificateState.SYNCED
				: EdgeCertificateState.ISSUING,
			storageKey: object.certificateName,
			storageGeneration: object.generation,
			fingerprintSha256,
			notAfter,
			gcpCertificateName: id,
			gcpMapEntryName: id,
			lastSyncedAt: context.now,
			// Surfaced by reportUnservedHostnames.
			lastError: pendingTooLong
				? `Certificate map entry still ${mapEntry?.state} after ${MAP_ENTRY_ACTIVATION_TIMEOUT_MS / 60_000} minutes`
				: null,
			removalRequestedAt: null,
		})
		.where(eq(tables.edgeCertificate.hostname, entry.hostname));

	if (served && entry.customDomainId) {
		await markCustomDomainVerified(entry.customDomainId, entry.hostname);
	}
}

async function removeStale(
	context: SyncContext,
	desired: Set<string>,
	rows: Map<string, EdgeCertificateRow>,
	mapEntries: MapEntry[],
): Promise<void> {
	const { gcp, config, now, result } = context;

	for (const mapEntry of mapEntries) {
		// Entries someone created by hand or with Terraform are not ours to
		// remove, even when their hostname is unknown.
		if (
			!mapEntry.managed ||
			!mapEntry.hostname ||
			desired.has(mapEntry.hostname)
		) {
			continue;
		}

		const row = rows.get(mapEntry.hostname);
		if (row && !row.removalRequestedAt) {
			// Keep serving briefly so a domain that is deleted and re-added, or a
			// replica that read a stale list, does not lose its certificate.
			await db
				.update(tables.edgeCertificate)
				.set({ removalRequestedAt: now })
				.where(eq(tables.edgeCertificate.id, row.id));
			continue;
		}
		if (
			row?.removalRequestedAt &&
			now.getTime() - row.removalRequestedAt.getTime() < config.removalGraceMs
		) {
			continue;
		}

		await gcp.deleteMapEntry(mapEntry.id);
		for (const certificateId of mapEntry.certificateIds) {
			await gcp.deleteCertificate(certificateId);
			context.certificateIds.delete(certificateId);
		}
		if (row) {
			await db
				.delete(tables.edgeCertificate)
				.where(eq(tables.edgeCertificate.id, row.id));
			rows.delete(mapEntry.hostname);
		}
		result.removed++;
		logger.info("Removed edge certificate", { hostname: mapEntry.hostname });
	}

	// Rows without GCP resources (never issued) can go right away.
	for (const row of rows.values()) {
		if (desired.has(row.hostname)) {
			continue;
		}
		const id = edgeResourceId(row.hostname);
		if (
			context.certificateIds.has(id) ||
			context.entriesByHostname.has(row.hostname)
		) {
			continue;
		}
		await db
			.delete(tables.edgeCertificate)
			.where(eq(tables.edgeCertificate.id, row.id));
	}
}

/**
 * Logs an error (routed to Slack) for every served certificate close to expiry.
 * Caddy renews a third of the lifetime before expiry, so this only fires when
 * issuance or the sync is stuck. Reported at most hourly.
 */
async function reportExpiringCertificates(now: Date): Promise<void> {
	if (now.getTime() - lastExpiryReportAt < EXPIRY_REPORT_INTERVAL_MS) {
		return;
	}
	lastExpiryReportAt = now.getTime();

	const expiring = await db.query.edgeCertificate.findMany({
		where: {
			state: { eq: EdgeCertificateState.SYNCED },
			notAfter: { lt: new Date(now.getTime() + EXPIRY_WARNING_MS) },
		},
		columns: { hostname: true, notAfter: true, lastError: true },
		limit: 50,
	});

	for (const certificate of expiring) {
		logger.error("Edge certificate expires soon", {
			hostname: certificate.hostname,
			notAfter: certificate.notAfter?.toISOString(),
			lastError: certificate.lastError,
		});
	}
}

/**
 * Logs an error (routed to Slack) for every hostname that resolves to Ploy but
 * the Gateway cannot serve: issuance or upload failed, or a platform
 * certificate is missing. Caddy may still serve these, so this is the signal to
 * keep (or move back) DNS on Caddy. Reported at most hourly.
 */
async function reportUnservedHostnames(
	config: EdgeTlsConfig,
	now: Date,
): Promise<void> {
	if (now.getTime() - lastUnservedReportAt < EXPIRY_REPORT_INTERVAL_MS) {
		return;
	}
	lastUnservedReportAt = now.getTime();

	const platform = new Set(platformHostnames(config));
	const rows = await db.query.edgeCertificate.findMany({
		where: {
			dnsPointsToEdge: true,
			state: { ne: EdgeCertificateState.SYNCED },
			removalRequestedAt: { isNull: true },
		},
		columns: { hostname: true, state: true, lastError: true },
	});
	const unserved = rows.filter(
		(row) => platform.has(row.hostname) || row.lastError !== null,
	);

	for (const row of unserved.slice(0, 50)) {
		logger.error("Edge certificate not served by the Gateway", {
			hostname: row.hostname,
			state: row.state,
			lastError: row.lastError,
		});
	}
}

/**
 * Logs an error (routed to Slack) once the edge uses most of its certificate
 * quota: past it, Certificate Manager rejects new certificates and new custom
 * domains only work through Caddy. Reported at most hourly.
 */
function reportQuotaUsage(
	config: EdgeTlsConfig,
	desiredCount: number,
	now: Date,
): void {
	if (
		desiredCount < config.certificateQuota * QUOTA_WARNING_RATIO ||
		now.getTime() - lastQuotaReportAt < EXPIRY_REPORT_INTERVAL_MS
	) {
		return;
	}
	lastQuotaReportAt = now.getTime();
	logger.error("Edge certificate quota nearly exhausted", {
		hostnames: desiredCount,
		quota: config.certificateQuota,
	});
}

/**
 * Mirrors Caddy's certificates into Certificate Manager: uploads new and
 * renewed certificates, maps them to their hostname and removes certificates
 * for hostnames that are no longer served.
 */
export async function runEdgeCertificateSync(
	config: EdgeTlsConfig = getEdgeTlsConfig(),
	gcp: EdgeTlsGcp = getGcp(config),
	now: Date = new Date(),
): Promise<EdgeSyncResult> {
	const desired = await desiredHostnames(config);
	const existingRows = await db.query.edgeCertificate.findMany();
	const rows = new Map(existingRows.map((row) => [row.hostname, row]));
	await ensureRows(desired, rows, now);

	const [objects, certificates, mapEntries] = await Promise.all([
		gcp.listObjects(
			config.storageBucket,
			`${config.storagePrefix}/certificates/`,
		),
		gcp.listCertificates(),
		gcp.listMapEntries(),
	]);
	const latest = latestCertificateObjects(objects, config.storagePrefix);

	const context: SyncContext = {
		config,
		gcp,
		certificateIds: new Set(certificates.map((certificate) => certificate.id)),
		entriesByHostname: new Map(
			mapEntries.flatMap((entry) =>
				entry.hostname ? [[entry.hostname, entry] as const] : [],
			),
		),
		hasPrimaryEntry: mapEntries.some((entry) => entry.hostname === null),
		uploadBudget: config.maxUploadsPerRun,
		result: {
			uploaded: 0,
			unchanged: 0,
			missingInStorage: 0,
			failed: 0,
			removed: 0,
		},
		now,
	};

	await forEachWithConcurrency(desired, CONCURRENCY, async (entry) => {
		const object = latest.get(entry.hostname);
		if (!object) {
			context.result.missingInStorage++;
			return;
		}

		try {
			await syncHostname(context, entry, rows.get(entry.hostname), object);
		} catch (error) {
			context.result.failed++;
			const message = error instanceof Error ? error.message : String(error);
			logger.warn("Edge certificate sync failed", {
				hostname: entry.hostname,
				error: message,
			});
			await db
				.update(tables.edgeCertificate)
				.set({ lastError: `Certificate upload failed: ${message}` })
				.where(eq(tables.edgeCertificate.hostname, entry.hostname));
		}
	});

	await removeStale(
		context,
		new Set(desired.map((entry) => entry.hostname)),
		rows,
		mapEntries,
	);

	await reportExpiringCertificates(now);
	await reportUnservedHostnames(config, now);
	reportQuotaUsage(config, desired.length, now);

	logger.info("Edge certificate sync finished", { ...context.result });
	return context.result;
}
