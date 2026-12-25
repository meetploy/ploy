import {
	acknowledgeLiveLogEntries,
	claimPendingLiveLogEntries,
	consumeLiveLogEntries,
	getPendingLiveLogCount,
	initLiveLogStreamConsumerGroup,
	isWorkerProcessEnabled,
	MAX_LOG_RETRY_COUNT,
} from "@meetploy/cache";
import { sql, tables, withStatementTimeout } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { normalizeLogMessage } from "@meetploy/shared";
import { createRetryGate, insertAnonymousLiveLogs } from "@meetploy/tools";

import type { StreamLiveLogEntry } from "@meetploy/cache";
import type { LiveLogLevel, LiveLogKind } from "@meetploy/db";

const LOG_BATCH_SIZE = 100;
const LOG_PROCESS_INTERVAL_MS = 1000;
const PENDING_CLAIM_INTERVAL_MS = 30000;
const PENDING_IDLE_THRESHOLD_MS = 60000;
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
 * Process a batch of live log entries - insert into DB and acknowledge on success.
 * Returns the number of successfully processed entries.
 */
async function processEntries(entries: StreamLiveLogEntry[]): Promise<number> {
	if (entries.length === 0) {
		return 0;
	}

	// An entry without a deployment cannot be inserted (deployment_id is NOT
	// NULL) and would fail the whole batch, so drop it and acknowledge it
	// separately instead of retrying it forever.
	const insertable = entries.filter((entry) => entry.deploymentId);
	const undeliverable = entries.filter((entry) => !entry.deploymentId);

	if (undeliverable.length > 0) {
		logger.warn("Dropping live log entries without a deployment", {
			count: undeliverable.length,
			firstEntryId: undeliverable[0]?.id,
		});
		await acknowledgeLiveLogEntries(undeliverable.map((e) => e.streamId));
	}

	if (insertable.length === 0) {
		return undeliverable.length;
	}

	// Database clock, not this process's: `processedAt` is the analytics
	// watermark. See the request log processor.
	const processedAt = sql`now()`;
	const anonymous = insertable.filter((entry) => entry.anonymous);
	const full = insertable.filter((entry) => !entry.anonymous);
	const values = full.map((entry) => ({
		id: entry.id,
		createdAt: new Date(entry.createdAt),
		deploymentId: entry.deploymentId,
		requestUrl: entry.requestUrl,
		level: entry.level as LiveLogLevel,
		kind: (entry.kind ?? "standard") as LiveLogKind,
		message: normalizeLogMessage(entry.message),
		metadata: entry.metadata,
		timestamp: new Date(entry.timestamp),
		processedAt,
		traceId: entry.traceId,
		price: entry.price ?? null,
	}));

	// Insert into database with ON CONFLICT DO NOTHING, bounded by a short
	// statement timeout so a slow batch fails fast instead of pinning a connection.
	await withStatementTimeout(LOG_INSERT_TIMEOUT_MS, async (tx) => {
		if (values.length > 0) {
			await tx.insert(tables.liveLog).values(values).onConflictDoNothing();
		}
		await insertAnonymousLiveLogs(
			tx,
			anonymous.map((entry) => ({
				id: entry.id,
				deploymentId: entry.deploymentId,
				level: entry.level as LiveLogLevel,
				kind: (entry.kind ?? "standard") as LiveLogKind,
				message: normalizeLogMessage(entry.message),
				metadata: entry.metadata,
				timestamp: new Date(entry.timestamp),
				price: entry.price ?? null,
			})),
		);
	});

	// Only acknowledge AFTER successful insertion
	const streamIds = insertable.map((e) => e.streamId);
	await acknowledgeLiveLogEntries(streamIds);

	return entries.length;
}

export async function processLiveLogQueue(): Promise<number> {
	if (isProcessing) {
		return 0;
	}

	if (queueGate.shouldWait()) {
		return 0;
	}

	if (!(await isWorkerProcessEnabled("live-log-queue"))) {
		return 0;
	}

	isProcessing = true;
	let totalProcessed = 0;

	try {
		const entries = await consumeLiveLogEntries(LOG_BATCH_SIZE);

		if (entries.length === 0) {
			queueGate.succeed("Live log queue processing recovered");
			return 0;
		}

		totalProcessed = await processEntries(entries);
		queueGate.succeed("Live log queue processing recovered");

		logger.debug("Processed live log entries from stream", {
			count: totalProcessed,
		});
	} catch (error) {
		queueGate.fail("Error processing live log queue", error);
	} finally {
		isProcessing = false;
	}

	return totalProcessed;
}

/**
 * Claim and process pending messages from failed/crashed consumers.
 */
async function processPendingMessages(): Promise<number> {
	if (isClaimingPending || pendingGate.shouldWait()) {
		return 0;
	}

	if (!(await isWorkerProcessEnabled("live-log-queue"))) {
		return 0;
	}

	isClaimingPending = true;
	let totalProcessed = 0;

	try {
		const entries = await claimPendingLiveLogEntries(
			PENDING_IDLE_THRESHOLD_MS,
			LOG_BATCH_SIZE,
		);

		if (entries.length === 0) {
			pendingGate.succeed("Pending live log processing recovered");
			return 0;
		}

		totalProcessed = await processEntries(entries);
		pendingGate.succeed("Pending live log processing recovered");

		logger.info("Recovered and processed pending live log entries", {
			count: totalProcessed,
		});
	} catch (error) {
		pendingGate.fail("Error processing pending live log entries", error, {
			maxRetries: MAX_LOG_RETRY_COUNT,
		});
	} finally {
		isClaimingPending = false;
	}

	return totalProcessed;
}

export async function startLiveLogQueueProcessor(): Promise<void> {
	if (processorIntervalId !== null) {
		logger.info("Live log queue processor is already running");
		return;
	}

	logger.info("Starting live log queue processor...");

	// Initialize the consumer group
	await initLiveLogStreamConsumerGroup();

	// Recover pending messages from previous runs in the background so a slow
	// database cannot block startup and delay pod readiness during deploys.
	void processPendingMessages()
		.then((recovered) => {
			if (recovered > 0) {
				logger.info("Recovered pending live log messages on startup", {
					count: recovered,
				});
			}
		})
		.catch((error: unknown) => {
			logger.error(
				"Error recovering pending live log messages on startup",
				error instanceof Error ? error : new Error(String(error)),
			);
		});

	// Start main processing loop
	processorIntervalId = setInterval(() => {
		processLiveLogQueue().catch((error: unknown) => {
			logger.error(
				"Error in live log queue processor interval",
				error instanceof Error ? error : new Error(String(error)),
			);
		});
	}, LOG_PROCESS_INTERVAL_MS);

	// Start pending message recovery loop
	pendingClaimIntervalId = setInterval(() => {
		processPendingMessages().catch((error: unknown) => {
			logger.error(
				"Error in pending live log message claim interval",
				error instanceof Error ? error : new Error(String(error)),
			);
		});
	}, PENDING_CLAIM_INTERVAL_MS);

	logger.info("Live log queue processor started");
}

export async function stopLiveLogQueueProcessor(): Promise<void> {
	if (processorIntervalId === null) {
		logger.info("Live log queue processor is not running");
		return;
	}

	logger.info("Stopping live log queue processor...");

	clearInterval(processorIntervalId);
	processorIntervalId = null;

	if (pendingClaimIntervalId !== null) {
		clearInterval(pendingClaimIntervalId);
		pendingClaimIntervalId = null;
	}

	// Process remaining logs in queue before shutdown
	let pendingCount = await getPendingLiveLogCount();
	let totalFlushed = 0;

	// First, process any new messages
	let processed = await processLiveLogQueue();
	while (processed > 0) {
		totalFlushed += processed;
		processed = await processLiveLogQueue();
	}

	// Then process any pending messages
	while (pendingCount > 0) {
		const processed = await processPendingMessages();
		if (processed === 0) {
			break;
		}
		totalFlushed += processed;
		pendingCount = await getPendingLiveLogCount();
	}

	if (totalFlushed > 0) {
		logger.info("Flushed remaining live log entries during shutdown", {
			count: totalFlushed,
		});
	}

	logger.info("Live log queue processor stopped");
}
