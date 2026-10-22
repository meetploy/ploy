import {
	acknowledgeLogEntries,
	claimPendingLogEntries,
	consumeLogEntries,
	getPendingLogCount,
	initLogStreamConsumerGroup,
	MAX_LOG_RETRY_COUNT,
} from "@meetploy/cache";
import { tables, withStatementTimeout } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { createRetryGate } from "@meetploy/tools";

import type { StreamLogEntry } from "@meetploy/cache";
import type { BuildLogLevel } from "@meetploy/db";

const LOG_BATCH_SIZE = 100;
const LOG_PROCESS_INTERVAL_MS = 1000;
const PENDING_CLAIM_INTERVAL_MS = 30000; // Check for abandoned messages every 30s
const PENDING_IDLE_THRESHOLD_MS = 60000; // Claim messages idle for 1 minute
const MAX_BACKOFF_MS = 30000;
/**
 * Per-statement timeout for the batch insert. Kept well below the pool's global
 * 60s timeout so a slow or lock-contended insert fails fast, releases its pooled
 * connection, and is retried via the pending stream instead of pinning a
 * connection and starving the rest of the process.
 */
const LOG_INSERT_TIMEOUT_MS = 10000;

let processorIntervalId: ReturnType<typeof setInterval> | null = null;
let pendingClaimIntervalId: ReturnType<typeof setInterval> | null = null;
let isProcessing = false;
let isClaimingPending = false;

const queueGate = createRetryGate({ maxMs: MAX_BACKOFF_MS });
const pendingGate = createRetryGate({ maxMs: MAX_BACKOFF_MS });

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
		level: entry.level as BuildLogLevel,
		message: entry.message,
		command: entry.command,
		createdAt: new Date(entry.createdAt),
	}));

	// Insert into database with ON CONFLICT DO NOTHING, bounded by a short
	// statement timeout so a slow batch fails fast instead of pinning a connection.
	// This handles duplicate messages from at-least-once delivery
	await withStatementTimeout(LOG_INSERT_TIMEOUT_MS, (tx) =>
		tx.insert(tables.buildLog).values(values).onConflictDoNothing(),
	);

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

	if (queueGate.shouldWait()) {
		return 0;
	}

	isProcessing = true;
	let totalProcessed = 0;

	try {
		const entries = await consumeLogEntries(LOG_BATCH_SIZE);

		if (entries.length === 0) {
			queueGate.succeed("Build log queue processing recovered");
			return 0;
		}

		totalProcessed = await processEntries(entries);
		queueGate.succeed("Build log queue processing recovered");

		logger.debug("Processed log entries from stream", {
			count: totalProcessed,
		});
	} catch (error) {
		queueGate.fail("Error processing log queue", error);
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
	if (isClaimingPending || pendingGate.shouldWait()) {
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
			pendingGate.succeed("Pending build log processing recovered");
			return 0;
		}

		totalProcessed = await processEntries(entries);
		pendingGate.succeed("Pending build log processing recovered");

		logger.info("Recovered and processed pending log entries", {
			count: totalProcessed,
		});
	} catch (error) {
		// Failed entries will be retried with exponential backoff
		// After MAX_LOG_RETRY_COUNT attempts, they are moved to the dead letter queue
		pendingGate.fail("Error processing pending log entries", error, {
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

	// Recover pending messages from previous runs in the background so a slow
	// database cannot block startup and delay pod readiness during deploys.
	void processPendingMessages()
		.then((recovered) => {
			if (recovered > 0) {
				logger.info("Recovered pending messages on startup", {
					count: recovered,
				});
			}
		})
		.catch((error: unknown) => {
			logger.error(
				"Error recovering pending messages on startup",
				error instanceof Error ? error : new Error(String(error)),
			);
		});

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
