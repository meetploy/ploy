import {
	acknowledgeDbUsageLogEntries,
	claimPendingDbUsageLogEntries,
	consumeDbUsageLogEntries,
	getPendingDbUsageLogCount,
	initDbUsageLogStreamConsumerGroup,
	isWorkerProcessEnabled,
	MAX_LOG_RETRY_COUNT,
} from "@meetploy/cache";
import { tables, withStatementTimeout } from "@meetploy/db";
import { logger } from "@meetploy/logger";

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
let consecutiveErrors = 0;
let nextRetryAt = 0;

/**
 * Filters out entries that are too old (exceed ENTRY_MAX_AGE_MS)
 * and acknowledges them so they are removed from the stream.
 */
async function dropStaleEntries(
	entries: StreamDbUsageLogEntry[],
): Promise<StreamDbUsageLogEntry[]> {
	const now = Date.now();
	const fresh: StreamDbUsageLogEntry[] = [];
	const staleStreamIds: string[] = [];

	for (const entry of entries) {
		const createdAt = entry.createdAt
			? new Date(entry.createdAt).getTime()
			: now;
		if (now - createdAt > ENTRY_MAX_AGE_MS) {
			staleStreamIds.push(entry.streamId);
		} else {
			fresh.push(entry);
		}
	}

	if (staleStreamIds.length > 0) {
		logger.warn("Dropping stale DB usage log entries that exceeded max age", {
			droppedCount: staleStreamIds.length,
			maxAgeMs: ENTRY_MAX_AGE_MS,
		});
		await acknowledgeDbUsageLogEntries(staleStreamIds);
	}

	return fresh;
}

async function processEntries(
	entries: StreamDbUsageLogEntry[],
): Promise<number> {
	if (entries.length === 0) {
		return 0;
	}

	// Drop entries that have been sitting in the queue too long
	const freshEntries = await dropStaleEntries(entries);
	if (freshEntries.length === 0) {
		return 0;
	}

	const processedAt = new Date();

	const toInsert = freshEntries.map((entry) => ({
		entry,
		value: {
			id: entry.id,
			createdAt: entry.createdAt ? new Date(entry.createdAt) : new Date(),
			organizationId: entry.organizationId,
			databaseId: entry.databaseId,
			rowsRead: entry.rowsRead,
			rowsWritten: entry.rowsWritten,
			price: entry.price,
			metadata: entry.metadata,
			processedAt,
		},
	}));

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
			entryCount: freshEntries.length,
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
				await acknowledgeDbUsageLogEntries([entry.streamId]);
			}
		}
	}

	// Acknowledge all successfully processed entries
	const streamIds = freshEntries.map((e) => e.streamId);
	await acknowledgeDbUsageLogEntries(streamIds);

	return freshEntries.length;
}

export async function processDbUsageLogQueue(): Promise<number> {
	if (isProcessing) {
		return 0;
	}

	if (Date.now() < nextRetryAt) {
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
			return 0;
		}

		totalProcessed = await processEntries(entries);
		consecutiveErrors = 0;
		nextRetryAt = 0;

		logger.debug("Processed DB usage log entries from stream", {
			count: totalProcessed,
		});
	} catch (error) {
		consecutiveErrors++;
		const baseBackoff = Math.min(
			1000 * Math.pow(2, consecutiveErrors),
			MAX_BACKOFF_MS,
		);
		// Add random jitter (0-25% of base) to prevent thundering herd
		const jitter = Math.floor(Math.random() * baseBackoff * 0.25);
		const backoff = baseBackoff + jitter;
		nextRetryAt = Date.now() + backoff;
		logger.error("Error processing DB usage log queue", {
			err: error,
			consecutiveErrors,
			nextRetryInMs: backoff,
		});
	} finally {
		isProcessing = false;
	}

	return totalProcessed;
}

async function processPendingMessages(): Promise<number> {
	if (isClaimingPending) {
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
		);

		if (entries.length === 0) {
			return 0;
		}

		totalProcessed = await processEntries(entries);

		logger.info("Recovered and processed pending DB usage log entries", {
			count: totalProcessed,
		});
	} catch (error) {
		logger.error("Error processing pending DB usage log entries", {
			err: error,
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
