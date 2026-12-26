import {
	acknowledgeDbUsageLogEntries,
	anonymousDbUsageLogEntry,
	claimPendingDbUsageLogEntries,
	consumeDbUsageLogEntries,
	getPendingDbUsageLogCount,
	initDbUsageLogStreamConsumerGroup,
	isWorkerProcessEnabled,
	MAX_LOG_RETRY_COUNT,
} from "@meetploy/cache";
import { db, RequestLogs, tables, withStatementTimeout } from "@meetploy/db";
import { runProjectWork } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import { fullHour } from "@meetploy/shared";
import { createRetryGate } from "@meetploy/tools";

import type { StreamDbUsageLogEntry } from "@meetploy/cache";

const LOG_BATCH_SIZE = 100;
const LOG_PROCESS_INTERVAL_MS = 1000;
const PENDING_CLAIM_INTERVAL_MS = 30000;
const PENDING_IDLE_THRESHOLD_MS = 60000;
const MAX_BACKOFF_MS = 120_000; // 2 minutes
/** Entries older than this are dropped before processing */
const ENTRY_MAX_AGE_MS = 5 * 60 * 1000; // 5 minutes
/**
 * Per-statement timeout for inserts. Kept well below the pool's global 60s
 * timeout so a slow or lock-contended insert fails fast, releases its pooled
 * connection, and is retried instead of pinning a connection.
 */
const LOG_INSERT_TIMEOUT_MS = 10000;

let processorIntervalId: ReturnType<typeof setInterval> | null = null;
let pendingClaimIntervalId: ReturnType<typeof setInterval> | null = null;
let isProcessing = false;
let isClaimingPending = false;

const queueGate = createRetryGate({ maxMs: MAX_BACKOFF_MS });
const pendingGate = createRetryGate({ maxMs: MAX_BACKOFF_MS });

/**
 * Filters out entries that are too old (exceed ENTRY_MAX_AGE_MS)
 * and acknowledges them so they are removed from the stream. One that tells
 * only the full hour of its call is never dropped, as its age is not known.
 */
async function dropStaleEntries(
	entries: StreamDbUsageLogEntry[],
): Promise<StreamDbUsageLogEntry[]> {
	const now = Date.now();
	const isStale = (entry: StreamDbUsageLogEntry) =>
		!entry.anonymous &&
		Boolean(entry.createdAt) &&
		now - new Date(entry.createdAt).getTime() > ENTRY_MAX_AGE_MS;
	const stale = entries.filter(isStale);

	if (stale.length > 0) {
		logger.warn("Dropping stale DB usage log entries that exceeded max age", {
			droppedCount: stale.length,
			maxAgeMs: ENTRY_MAX_AGE_MS,
		});
		await acknowledgeDbUsageLogEntries(stale);
	}

	return entries.filter((entry) => !isStale(entry));
}

/**
 * Marks the calls of databases that a project with request logs off uses as
 * well. Nobody could tell them from the calls of that project.
 */
async function markSharedDatabases(
	entries: StreamDbUsageLogEntry[],
): Promise<StreamDbUsageLogEntry[]> {
	const databaseIds = new Set(
		entries
			.filter((entry) => !entry.anonymous)
			.map((entry) => entry.databaseId),
	);
	if (databaseIds.size === 0) {
		return entries;
	}
	const bindings = await db.query.projectDatabaseBinding.findMany({
		where: {
			databaseId: { in: [...databaseIds] },
			project: { requestLogs: { ne: RequestLogs.FULL } },
		},
		columns: { databaseId: true },
	});
	const shared = new Set(bindings.map((binding) => binding.databaseId));
	return entries.map((entry) =>
		shared.has(entry.databaseId) ? anonymousDbUsageLogEntry(entry) : entry,
	);
}

/** An entry is given up after many failures, maybe because this fails too. */
async function mustBeAnonymous(
	entry: Pick<StreamDbUsageLogEntry, "databaseId">,
): Promise<boolean> {
	try {
		const binding = await db.query.projectDatabaseBinding.findFirst({
			where: {
				databaseId: entry.databaseId,
				project: { requestLogs: { ne: RequestLogs.FULL } },
			},
			columns: { id: true },
		});
		return binding !== undefined;
	} catch {
		return true;
	}
}

async function insertEntries(entries: StreamDbUsageLogEntry[]): Promise<void> {
	const toInsert = entries.map((entry) => {
		const time = (value: Date) => (entry.anonymous ? fullHour(value) : value);
		return {
			entry,
			value: {
				id: entry.id,
				createdAt: time(
					entry.createdAt ? new Date(entry.createdAt) : new Date(),
				),
				organizationId: entry.organizationId,
				databaseId: entry.databaseId,
				rowsRead: entry.rowsRead,
				rowsWritten: entry.rowsWritten,
				price: entry.price,
				metadata: entry.metadata,
				processedAt: time(new Date()),
			},
		};
	});

	try {
		await withStatementTimeout(LOG_INSERT_TIMEOUT_MS, (tx) =>
			tx
				.insert(tables.dbUsageLog)
				.values(toInsert.map((v) => v.value))
				.onConflictDoNothing(),
		);
	} catch (batchError) {
		// Batch insert failed (e.g. FK constraint violation on a deleted database).
		// Fall back to one-by-one inserts so valid entries are not blocked.
		logger.warn("Batch insert failed, falling back to individual inserts", {
			err: batchError,
			entryCount: entries.length,
		});

		for (const { entry, value } of toInsert) {
			try {
				await withStatementTimeout(LOG_INSERT_TIMEOUT_MS, (tx) =>
					tx.insert(tables.dbUsageLog).values(value).onConflictDoNothing(),
				);
			} catch (individualError) {
				logger.error("Dropping DB usage log entry after failed insert", {
					err: individualError,
					entry: {
						id: entry.id,
						organizationId: entry.organizationId,
						databaseId: entry.databaseId,
						rowsRead: entry.rowsRead,
						rowsWritten: entry.rowsWritten,
						price: entry.price,
						createdAt: entry.createdAt,
						streamId: entry.streamId,
						deliveryCount: entry.deliveryCount,
					},
				});
				// Acknowledge the failed entry so it's removed from the stream
				await acknowledgeDbUsageLogEntries([entry]);
			}
		}
	}
}

async function processEntries(
	entries: StreamDbUsageLogEntry[],
): Promise<number> {
	if (entries.length === 0) {
		return 0;
	}

	// Drop entries that have been sitting in the queue too long
	const freshEntries = await markSharedDatabases(
		await dropStaleEntries(entries),
	);
	for (const anonymous of [false, true]) {
		const batch = freshEntries.filter(
			(entry) => (entry.anonymous ?? false) === anonymous,
		);
		if (batch.length > 0) {
			await runProjectWork(anonymous, () => insertEntries(batch));
		}
	}

	// Acknowledge all successfully processed entries
	await acknowledgeDbUsageLogEntries(freshEntries);

	return freshEntries.length;
}

export async function processDbUsageLogQueue(): Promise<number> {
	if (isProcessing) {
		return 0;
	}

	if (queueGate.shouldWait()) {
		return 0;
	}

	if (!(await isWorkerProcessEnabled("db-usage-log-queue"))) {
		return 0;
	}

	isProcessing = true;
	let totalProcessed = 0;

	try {
		const entries = await consumeDbUsageLogEntries(LOG_BATCH_SIZE);

		if (entries.length === 0) {
			queueGate.succeed("DB usage log queue processing recovered");
			return 0;
		}

		totalProcessed = await processEntries(entries);
		queueGate.succeed("DB usage log queue processing recovered");

		logger.debug("Processed DB usage log entries from stream", {
			count: totalProcessed,
		});
	} catch (error) {
		queueGate.fail("Error processing DB usage log queue", error);
	} finally {
		isProcessing = false;
	}

	return totalProcessed;
}

async function processPendingMessages(): Promise<number> {
	if (isClaimingPending || pendingGate.shouldWait()) {
		return 0;
	}

	if (!(await isWorkerProcessEnabled("db-usage-log-queue"))) {
		return 0;
	}

	isClaimingPending = true;
	let totalProcessed = 0;

	try {
		const entries = await claimPendingDbUsageLogEntries(
			PENDING_IDLE_THRESHOLD_MS,
			LOG_BATCH_SIZE,
			mustBeAnonymous,
		);

		if (entries.length === 0) {
			pendingGate.succeed("Pending DB usage log processing recovered");
			return 0;
		}

		totalProcessed = await processEntries(entries);
		pendingGate.succeed("Pending DB usage log processing recovered");

		logger.info("Recovered and processed pending DB usage log entries", {
			count: totalProcessed,
		});
	} catch (error) {
		pendingGate.fail("Error processing pending DB usage log entries", error, {
			maxRetries: MAX_LOG_RETRY_COUNT,
		});
	} finally {
		isClaimingPending = false;
	}

	return totalProcessed;
}

export async function startDbUsageLogQueueProcessor(): Promise<void> {
	if (processorIntervalId !== null) {
		logger.info("DB usage log queue processor is already running");
		return;
	}

	logger.info("Starting DB usage log queue processor...");

	await initDbUsageLogStreamConsumerGroup();

	// Recover pending messages from previous runs in the background so a slow
	// database cannot block startup and delay pod readiness during deploys.
	void processPendingMessages()
		.then((recovered) => {
			if (recovered > 0) {
				logger.info("Recovered pending DB usage log messages on startup", {
					count: recovered,
				});
			}
		})
		.catch((error: unknown) => {
			logger.error(
				"Error recovering pending DB usage log messages on startup",
				{
					err: error,
				},
			);
		});

	processorIntervalId = setInterval(() => {
		processDbUsageLogQueue().catch((error: unknown) => {
			logger.error("Error in DB usage log queue processor interval", {
				err: error instanceof Error ? error : new Error(String(error)),
			});
		});
	}, LOG_PROCESS_INTERVAL_MS);

	pendingClaimIntervalId = setInterval(() => {
		processPendingMessages().catch((error: unknown) => {
			logger.error("Error in pending DB usage log message claim interval", {
				err: error instanceof Error ? error : new Error(String(error)),
			});
		});
	}, PENDING_CLAIM_INTERVAL_MS);

	logger.info("DB usage log queue processor started");
}

export async function stopDbUsageLogQueueProcessor(): Promise<void> {
	if (processorIntervalId === null) {
		logger.info("DB usage log queue processor is not running");
		return;
	}

	logger.info("Stopping DB usage log queue processor...");

	clearInterval(processorIntervalId);
	processorIntervalId = null;

	if (pendingClaimIntervalId !== null) {
		clearInterval(pendingClaimIntervalId);
		pendingClaimIntervalId = null;
	}

	let pendingCount = await getPendingDbUsageLogCount();
	let totalFlushed = 0;

	let processed = await processDbUsageLogQueue();
	while (processed > 0) {
		totalFlushed += processed;
		processed = await processDbUsageLogQueue();
	}

	while (pendingCount > 0) {
		const flushed = await processPendingMessages();
		if (flushed === 0) {
			break;
		}
		totalFlushed += flushed;
		pendingCount = await getPendingDbUsageLogCount();
	}

	if (totalFlushed > 0) {
		logger.info("Flushed remaining DB usage log entries during shutdown", {
			count: totalFlushed,
		});
	}

	logger.info("DB usage log queue processor stopped");
}
