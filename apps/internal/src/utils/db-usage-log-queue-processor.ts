import {
	acknowledgeDbUsageLogEntries,
	claimPendingDbUsageLogEntries,
	consumeDbUsageLogEntries,
	getPendingDbUsageLogCount,
	initDbUsageLogStreamConsumerGroup,
	MAX_LOG_RETRY_COUNT,
} from "@meetploy/cache";
import { db, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { StreamDbUsageLogEntry } from "@meetploy/cache";

const LOG_BATCH_SIZE = 100;
const LOG_PROCESS_INTERVAL_MS = 1000;
const PENDING_CLAIM_INTERVAL_MS = 30000;
const PENDING_IDLE_THRESHOLD_MS = 60000;
const MAX_BACKOFF_MS = 30000;

let processorIntervalId: ReturnType<typeof setInterval> | null = null;
let pendingClaimIntervalId: ReturnType<typeof setInterval> | null = null;
let isProcessing = false;
let isClaimingPending = false;
let consecutiveErrors = 0;
let nextRetryAt = 0;

async function processEntries(
	entries: StreamDbUsageLogEntry[],
): Promise<number> {
	if (entries.length === 0) {
		return 0;
	}

	const processedAt = new Date();
	const values = entries.map((entry) => ({
		id: entry.id,
		createdAt: entry.createdAt ? new Date(entry.createdAt) : new Date(),
		organizationId: entry.organizationId,
		databaseId: entry.databaseId,
		rowsRead: entry.rowsRead,
		rowsWritten: entry.rowsWritten,
		price: entry.price,
		metadata: entry.metadata,
		processedAt,
	}));

	try {
		await db.insert(tables.dbUsageLog).values(values).onConflictDoNothing();
	} catch (error) {
		logger.error("Failed to insert DB usage log entries", {
			err: error,
			entryCount: entries.length,
			firstEntryId: entries[0]?.id,
		});
		throw error;
	}

	const streamIds = entries.map((e) => e.streamId);
	await acknowledgeDbUsageLogEntries(streamIds);

	return entries.length;
}

export async function processDbUsageLogQueue(): Promise<number> {
	if (isProcessing) {
		return 0;
	}

	if (Date.now() < nextRetryAt) {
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
		const backoff = Math.min(
			1000 * Math.pow(2, consecutiveErrors),
			MAX_BACKOFF_MS,
		);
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

	try {
		const recovered = await processPendingMessages();
		if (recovered > 0) {
			logger.info("Recovered pending DB usage log messages on startup", {
				count: recovered,
			});
		}
	} catch (error) {
		logger.error("Error recovering pending DB usage log messages on startup", {
			err: error,
		});
	}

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
