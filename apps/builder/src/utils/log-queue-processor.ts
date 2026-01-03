import {
	acknowledgeLogEntries,
	claimPendingLogEntries,
	consumeLogEntries,
	getPendingLogCount,
	initLogStreamConsumerGroup,
	MAX_LOG_RETRY_COUNT,
} from "@ploy/cache";
import { db, tables } from "@ploy/db";
import { logger } from "@ploy/logger";

import type { StreamLogEntry } from "@ploy/cache";
import type { DeploymentLogLevel } from "@ploy/db";

const LOG_BATCH_SIZE = 100;
const LOG_PROCESS_INTERVAL_MS = 1000;
const PENDING_CLAIM_INTERVAL_MS = 30000; // Check for abandoned messages every 30s
const PENDING_IDLE_THRESHOLD_MS = 60000; // Claim messages idle for 1 minute

let processorIntervalId: ReturnType<typeof setInterval> | null = null;
let pendingClaimIntervalId: ReturnType<typeof setInterval> | null = null;
let isProcessing = false;
let isClaimingPending = false;

/**
 * Process a batch of log entries - insert into DB and acknowledge on success.
 * Returns the number of successfully processed entries.
 */
async function processEntries(entries: StreamLogEntry[]): Promise<number> {
	if (entries.length === 0) {
		return 0;
	}

	const values = entries.map((entry) => ({
		id: entry.id,
		deploymentId: entry.deploymentId,
		level: entry.level as DeploymentLogLevel,
		message: entry.message,
		command: entry.command,
		createdAt: new Date(entry.createdAt),
		sequence: entry.sequence,
	}));

	// Insert into database with ON CONFLICT DO NOTHING
	// This handles duplicate messages from at-least-once delivery
	await db.insert(tables.deploymentLog).values(values).onConflictDoNothing();

	// Only acknowledge AFTER successful insertion
	// This ensures at-least-once delivery
	const streamIds = entries.map((e) => e.streamId);
	await acknowledgeLogEntries(streamIds);

	return entries.length;
}

export async function processLogQueue(): Promise<number> {
	if (isProcessing) {
		return 0;
	}

	isProcessing = true;
	let totalProcessed = 0;

	try {
		const entries = await consumeLogEntries(LOG_BATCH_SIZE);

		if (entries.length === 0) {
			return 0;
		}

		totalProcessed = await processEntries(entries);

		logger.debug("Processed log entries from stream", {
			count: totalProcessed,
		});
	} catch (error) {
		// If processing fails, the messages remain unacknowledged in the stream
		// They will be reclaimed and retried by claimPendingLogEntries with exponential backoff
		// After MAX_LOG_RETRY_COUNT attempts, they will be moved to the dead letter queue
		logger.error("Error processing log queue", {
			err: error instanceof Error ? error : new Error(String(error)),
			maxRetries: MAX_LOG_RETRY_COUNT,
		});
	} finally {
		isProcessing = false;
	}

	return totalProcessed;
}

/**
 * Claim and process pending messages from failed/crashed consumers.
 * This ensures at-least-once delivery by recovering unacknowledged messages.
 */
async function processPendingMessages(): Promise<number> {
	if (isClaimingPending) {
		return 0;
	}

	isClaimingPending = true;
	let totalProcessed = 0;

	try {
		const entries = await claimPendingLogEntries(
			PENDING_IDLE_THRESHOLD_MS,
			LOG_BATCH_SIZE,
		);

		if (entries.length === 0) {
			return 0;
		}

		totalProcessed = await processEntries(entries);

		logger.info("Recovered and processed pending log entries", {
			count: totalProcessed,
		});
	} catch (error) {
		// Failed entries will be retried with exponential backoff
		// After MAX_LOG_RETRY_COUNT attempts, they are moved to the dead letter queue
		logger.error("Error processing pending log entries", {
			err: error instanceof Error ? error : new Error(String(error)),
			maxRetries: MAX_LOG_RETRY_COUNT,
		});
	} finally {
		isClaimingPending = false;
	}

	return totalProcessed;
}

export async function startLogQueueProcessor(): Promise<void> {
	if (processorIntervalId !== null) {
		logger.info("Log queue processor is already running");
		return;
	}

	logger.info("Starting log queue processor...");

	// Initialize the consumer group
	await initLogStreamConsumerGroup();

	// Process any pending messages from previous runs on startup
	try {
		const recovered = await processPendingMessages();
		if (recovered > 0) {
			logger.info("Recovered pending messages on startup", {
				count: recovered,
			});
		}
	} catch (error) {
		logger.error(
			"Error recovering pending messages on startup",
			error instanceof Error ? error : new Error(String(error)),
		);
	}

	// Start main processing loop
	processorIntervalId = setInterval(() => {
		processLogQueue().catch((error) => {
			logger.error(
				"Error in log queue processor interval",
				error instanceof Error ? error : new Error(String(error)),
			);
		});
	}, LOG_PROCESS_INTERVAL_MS);

	// Start pending message recovery loop
	pendingClaimIntervalId = setInterval(() => {
		processPendingMessages().catch((error) => {
			logger.error(
				"Error in pending message claim interval",
				error instanceof Error ? error : new Error(String(error)),
			);
		});
	}, PENDING_CLAIM_INTERVAL_MS);

	logger.info("Log queue processor started");
}

export async function stopLogQueueProcessor(): Promise<void> {
	if (processorIntervalId === null) {
		logger.info("Log queue processor is not running");
		return;
	}

	logger.info("Stopping log queue processor...");

	clearInterval(processorIntervalId);
	processorIntervalId = null;

	if (pendingClaimIntervalId !== null) {
		clearInterval(pendingClaimIntervalId);
		pendingClaimIntervalId = null;
	}

	// Process remaining logs in queue before shutdown
	let pendingCount = await getPendingLogCount();
	let totalFlushed = 0;

	// First, process any new messages
	while (true) {
		const processed = await processLogQueue();
		if (processed === 0) {
			break;
		}
		totalFlushed += processed;
	}

	// Then process any pending messages (from this or other consumers)
	while (pendingCount > 0) {
		const processed = await processPendingMessages();
		if (processed === 0) {
			break;
		}
		totalFlushed += processed;
		pendingCount = await getPendingLogCount();
	}

	if (totalFlushed > 0) {
		logger.info("Flushed remaining log entries during shutdown", {
			count: totalFlushed,
		});
	}

	logger.info("Log queue processor stopped");
}
