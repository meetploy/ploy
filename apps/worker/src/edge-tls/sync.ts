import { invalidateSWRCache } from "@meetploy/cache";
import {
	and,
	db,
	EdgeCertificateState,
	eq,
	listEdgeHostnames,
	tables,
	isNull,
	or,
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
import { createServingVerifier, needsServingReset } from "./serving-runtime.js";

import type { CertificateObject } from "./caddy-storage.js";
import type { EdgeTlsConfig } from "./config.js";
import type { EdgeTlsGcp, MapEntry } from "./gcp.js";
import type { ServingPromotionTransaction } from "./serving-promotion.js";
import type { ServingVerifier } from "./serving-runtime.js";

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
	ownerOrganizationId?: string;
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
	reader?: Parameters<typeof listEdgeHostnames>[0],
): Promise<DesiredHostname[]> {
	const customer = await listEdgeHostnames(reader);
	return [
		...platformHostnames(config).map((hostname) => ({
			hostname,
			platform: true,
		})),
		...customer.map((entry) => ({
			hostname: entry.hostname,
			customDomainId: entry.customDomainId,
			ownerOrganizationId: entry.ownerOrganizationId,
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
	transaction: ServingPromotionTransaction,
	customDomainId: string,
	hostname: string,
): Promise<{ exists: boolean; changed: boolean }> {
	const updated = await transaction
		.update(tables.customDomain)
		.set({ verified: true, verifiedAt: new Date() })
		.where(
			and(
				eq(tables.customDomain.id, customDomainId),
				eq(tables.customDomain.domain, hostname),
				eq(tables.customDomain.verified, false),
			),
		)
		.returning({ id: tables.customDomain.id });
	if (updated.length > 0) {
		return { exists: true, changed: true };
	}
	const existing = await transaction.query.customDomain.findFirst({
		where: {
			id: { eq: customDomainId },
			domain: { eq: hostname },
			verified: true,
		},
		columns: { id: true },
	});
	return { exists: !!existing, changed: false };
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
	verifyServing: ServingVerifier;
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
	const needsPrimary =
		entry.hostname === `*.${config.platformDomain}` && !context.hasPrimaryEntry;
	if (
		!config.servingProfile &&
		entry.platform &&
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
	if (!certificateExists || storageChanged || !fingerprintSha256) {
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
		await gcp.createMapEntry(PRIMARY_MAP_ENTRY_ID, { primary: true }, id);
		context.hasPrimaryEntry = true;
	}
	let established =
		row?.state === EdgeCertificateState.SYNCED && !storageChanged;
	if (established && entry.customDomainId) {
		const domain = await db.query.customDomain.findFirst({
			where: {
				id: { eq: entry.customDomainId },
				domain: { eq: entry.hostname },
				verified: true,
			},
			columns: { id: true },
		});
		established = !!domain;
	}
	const pendingTooLong =
		mapEntry?.createdAt &&
		mapEntry.state !== "ACTIVE" &&
		context.now.getTime() - mapEntry.createdAt.getTime() >
			MAP_ENTRY_ACTIVATION_TIMEOUT_MS;
	await db
		.update(tables.edgeCertificate)
		.set({
			state: established
				? EdgeCertificateState.SYNCED
				: EdgeCertificateState.ISSUING,
			storageKey: object.certificateName,
			storageGeneration: object.generation,
			fingerprintSha256,
			notAfter,
			gcpCertificateName: id,
			gcpMapEntryName: id,
			lastSyncedAt: context.now,
			removalRequestedAt: null,
		})
		.where(eq(tables.edgeCertificate.hostname, entry.hostname));
	let newlyVerified = false;
	const verification = await context.verifyServing(
		{
			hostname: entry.hostname,
			bindingId: entry.customDomainId ?? `routing:${entry.hostname}`,
			ownerOrganizationId: entry.ownerOrganizationId,
			certificateResource: id,
			storageKey: object.certificateName,
			storageGeneration: object.generation,
			expectedLeafSha256: fingerprintSha256,
			mapActive:
				mapEntry?.state === "ACTIVE" && mapEntry.certificateIds.includes(id),
			resetEvidence: needsServingReset(row?.lastError),
		},
		async (transaction) => {
			// Re-read desired ownership while fenced; removed/re-added bindings cannot inherit a receipt.
			if (entry.customDomainId) {
				const domain = await transaction.query.customDomain.findFirst({
					where: {
						id: { eq: entry.customDomainId },
						domain: { eq: entry.hostname },
					},
					columns: { id: true },
				});
				if (!domain) {
					return false;
				}
			} else if (
				!entry.platform &&
				!(await desiredHostnames(config, transaction)).some(
					(current) =>
						current.hostname === entry.hostname && !current.customDomainId,
				)
			) {
				return false;
			}
			const changed = await transaction
				.update(tables.edgeCertificate)
				.set({ state: EdgeCertificateState.SYNCED, lastError: null })
				.where(
					and(
						eq(tables.edgeCertificate.hostname, entry.hostname),
						eq(tables.edgeCertificate.storageGeneration, object.generation),
						eq(tables.edgeCertificate.storageKey, object.certificateName),
						eq(tables.edgeCertificate.fingerprintSha256, fingerprintSha256),
						isNull(tables.edgeCertificate.removalRequestedAt),
						eq(
							tables.edgeCertificate.lastError,
							"SERVING_PROOF_ROUND_INCOMPLETE",
						),
					),
				)
				.returning({ id: tables.edgeCertificate.id });
			if (changed.length !== 1) {
				return false;
			}
			if (entry.customDomainId) {
				const marked = await markCustomDomainVerified(
					transaction,
					entry.customDomainId,
					entry.hostname,
				);
				newlyVerified = marked.changed;
				if (!marked.exists) {
					return false;
				}
			}
			return true;
		},
	);
	if (verification.ready) {
		if (newlyVerified) {
			logger.info("Custom domain verified by stable Gateway serving proof", {
				customDomainId: entry.customDomainId,
				domain: entry.hostname,
			});
		}
		// At-least-once after commit: a retry also repairs an interrupted invalidation.
		if (entry.customDomainId) {
			try {
				await invalidateSWRCache(
					`deployment-resolver-target:${entry.hostname}`,
				);
			} catch {
				await db
					.update(tables.edgeCertificate)
					.set({ lastError: "SERVING_CACHE_INVALIDATION_PENDING" })
					.where(
						and(
							eq(tables.edgeCertificate.hostname, entry.hostname),
							or(
								isNull(tables.edgeCertificate.lastError),
								eq(
									tables.edgeCertificate.lastError,
									"SERVING_CACHE_INVALIDATION_PENDING",
								),
							),
						),
					);
			}
		}
		if (certificateExists && !storageChanged) {
			result.unchanged++;
		}
	} else if (pendingTooLong) {
		await db
			.update(tables.edgeCertificate)
			.set({
				lastError: `Certificate map entry still ${mapEntry?.state} after ${MAP_ENTRY_ACTIVATION_TIMEOUT_MS / 60_000} minutes`,
			})
			.where(eq(tables.edgeCertificate.hostname, entry.hostname));
	} else if (verification.reset) {
		await db
			.update(tables.edgeCertificate)
			.set({ lastError: "SERVING_PROOF_RESET_REQUIRED" })
			.where(eq(tables.edgeCertificate.hostname, entry.hostname));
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
		(row) => platform.has(row.hostname) || needsServingReset(row.lastError),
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
	verifyServing: ServingVerifier = createServingVerifier(config, gcp),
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
		verifyServing,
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
