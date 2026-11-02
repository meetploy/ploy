import {
	acknowledgeRequestLogEntries,
	claimPendingRequestLogEntries,
	consumeRequestLogEntries,
	getPendingRequestLogCount,
	initRequestLogStreamConsumerGroup,
	isWorkerProcessEnabled,
	MAX_LOG_RETRY_COUNT,
} from "@meetploy/cache";
import { sql, tables, withStatementTimeout } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { isBrowserUserAgent } from "@meetploy/shared";
import { createRetryGate } from "@meetploy/tools";

import type { StreamRequestLogEntry } from "@meetploy/cache";

/**
 * Request headers arrive as an arbitrary jsonb payload, and header names are
 * case-insensitive, so both spellings have to be considered.
 */
function readUserAgent(headers: unknown): string | undefined {
	if (typeof headers !== "object" || headers === null) {
		return undefined;
	}

	const record = headers as Record<string, unknown>;
	const value = record["user-agent"] ?? record["User-Agent"];

	return typeof value === "string" ? value : undefined;
}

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
 * Process a batch of request log entries - insert into DB and acknowledge on success.
 * Returns the number of successfully processed entries.
 */
async function processEntries(
	entries: StreamRequestLogEntry[],
): Promise<number> {
	if (entries.length === 0) {
		return 0;
	}

	// An entry without a deployment cannot be inserted (deployment_id is NOT
	// NULL) and would fail the whole batch, so drop it and acknowledge it
	// separately instead of retrying it forever.
	const insertable = entries.filter((entry) => entry.deploymentId);
	const undeliverable = entries.filter((entry) => !entry.deploymentId);

	if (undeliverable.length > 0) {
		logger.warn("Dropping request log entries without a deployment", {
			count: undeliverable.length,
			firstEntryId: undeliverable[0]?.id,
		});
		await acknowledgeRequestLogEntries(undeliverable.map((e) => e.streamId));
	}

	if (insertable.length === 0) {
		return undeliverable.length;
	}

	// `processedAt` is the analytics watermark, so it must come from the database
	// clock rather than this process's, otherwise clock skew could place a row
	// behind a watermark that has already advanced past it.
	const processedAt = sql`now()`;
	const values = insertable.map((entry) => ({
		id: entry.id,
		createdAt: entry.createdAt ? new Date(entry.createdAt) : new Date(),
		deploymentId: entry.deploymentId,
		method: entry.method,
		path: entry.path,
		url: entry.url,
		headers: entry.headers,
		statusCode: entry.statusCode,
		clientIp: entry.clientIp,
		wallTime: entry.wallTime,
		cpuTime: entry.cpuTime,
		outcome: entry.outcome,
		timestamp: entry.timestamp ? new Date(entry.timestamp) : new Date(),
		processedAt,
		// Analytics fields
		responseContentType: entry.responseContentType,
		origin: entry.origin,
		requestSize: entry.requestSize,
		responseSize: entry.responseSize,
		isPageview: entry.isPageview ?? false,
		visitorHash: entry.visitorHash,
		newVisitor: entry.newVisitor ?? false,
		sessionPageview: entry.sessionPageview,
		// Classified once here so the aggregate query never has to run regexes
		// against the headers jsonb.
		isBrowser: isBrowserUserAgent(readUserAgent(entry.headers)),
		traceId: entry.traceId,
		requestId: entry.requestId,
		handlerPod: entry.handlerPod,
		callerDeploymentId: entry.callerDeploymentId,
		trigger: entry.trigger,
	}));

	try {
		// Insert into database with ON CONFLICT DO NOTHING, bounded by a short
		// statement timeout so a slow batch fails fast instead of pinning a connection.
		await withStatementTimeout(LOG_INSERT_TIMEOUT_MS, async (tx) => {
			await tx.insert(tables.requestLog).values(values).onConflictDoNothing();
			const correlations = values.flatMap((value) =>
				value.requestId
					? [{ requestId: value.requestId, requestLogId: value.id }]
					: [],
			);
			if (correlations.length) {
				await tx
					.insert(tables.requestLogCorrelation)
					.values(correlations)
					.onConflictDoNothing();
			}
		});
	} catch (error) {
		logger.error("Failed to insert request log entries", {
			err: error,
			entryCount: insertable.length,
			firstEntryId: insertable[0]?.id,
		});
		throw error;
	}

	// Only acknowledge AFTER successful insertion
	const streamIds = insertable.map((e) => e.streamId);
	await acknowledgeRequestLogEntries(streamIds);

	return entries.length;
}

export async function processRequestLogQueue(): Promise<number> {
	if (isProcessing) {
		return 0;
	}

	if (queueGate.shouldWait()) {
		return 0;
	}

	if (!(await isWorkerProcessEnabled("request-log-queue"))) {
		return 0;
	}

	isProcessing = true;
	let totalProcessed = 0;

	try {
		const entries = await consumeRequestLogEntries(LOG_BATCH_SIZE);

		if (entries.length === 0) {
			queueGate.succeed("Request log queue processing recovered");
			return 0;
		}

		totalProcessed = await processEntries(entries);
		queueGate.succeed("Request log queue processing recovered");

		logger.debug("Processed request log entries from stream", {
			count: totalProcessed,
		});
	} catch (error) {
		queueGate.fail("Error processing request log queue", error);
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

	if (!(await isWorkerProcessEnabled("request-log-queue"))) {
		return 0;
	}

	isClaimingPending = true;
	let totalProcessed = 0;

	try {
		const entries = await claimPendingRequestLogEntries(
			PENDING_IDLE_THRESHOLD_MS,
			LOG_BATCH_SIZE,
		);

		if (entries.length === 0) {
			pendingGate.succeed("Pending request log processing recovered");
			return 0;
		}

		totalProcessed = await processEntries(entries);
		pendingGate.succeed("Pending request log processing recovered");

		logger.info("Recovered and processed pending request log entries", {
			count: totalProcessed,
		});
	} catch (error) {
		pendingGate.fail("Error processing pending request log entries", error, {
			maxRetries: MAX_LOG_RETRY_COUNT,
		});
	} finally {
		isClaimingPending = false;
	}

	return totalProcessed;
}

export async function startRequestLogQueueProcessor(): Promise<void> {
	if (processorIntervalId !== null) {
		logger.info("Request log queue processor is already running");
		return;
	}

	logger.info("Starting request log queue processor...");

	// Initialize the consumer group
	await initRequestLogStreamConsumerGroup();

	// Recover pending messages from previous runs in the background so a slow
	// database cannot block startup and delay pod readiness during deploys.
	void processPendingMessages()
		.then((recovered) => {
			if (recovered > 0) {
				logger.info("Recovered pending request log messages on startup", {
					count: recovered,
				});
			}
		})
		.catch((error: unknown) => {
			logger.error("Error recovering pending request log messages on startup", {
				err: error,
			});
		});

	// Start main processing loop
	processorIntervalId = setInterval(() => {
		processRequestLogQueue().catch((error: unknown) => {
			logger.error("Error in request log queue processor interval", {
				err: error instanceof Error ? error : new Error(String(error)),
			});
		});
	}, LOG_PROCESS_INTERVAL_MS);

	// Start pending message recovery loop
	pendingClaimIntervalId = setInterval(() => {
		processPendingMessages().catch((error: unknown) => {
			logger.error("Error in pending request log message claim interval", {
				err: error instanceof Error ? error : new Error(String(error)),
			});
		});
	}, PENDING_CLAIM_INTERVAL_MS);

	logger.info("Request log queue processor started");
}

export async function stopRequestLogQueueProcessor(): Promise<void> {
	if (processorIntervalId === null) {
		logger.info("Request log queue processor is not running");
		return;
	}

	logger.info("Stopping request log queue processor...");

	clearInterval(processorIntervalId);
	processorIntervalId = null;

	if (pendingClaimIntervalId !== null) {
		clearInterval(pendingClaimIntervalId);
		pendingClaimIntervalId = null;
	}

	// Process remaining logs in queue before shutdown
	let pendingCount = await getPendingRequestLogCount();
	let totalFlushed = 0;

	// First, process any new messages
	let processed = await processRequestLogQueue();
	while (processed > 0) {
		totalFlushed += processed;
		processed = await processRequestLogQueue();
	}

	// Then process any pending messages
	while (pendingCount > 0) {
		const processed = await processPendingMessages();
		if (processed === 0) {
			break;
		}
		totalFlushed += processed;
		pendingCount = await getPendingRequestLogCount();
	}

	if (totalFlushed > 0) {
		logger.info("Flushed remaining request log entries during shutdown", {
			count: totalFlushed,
		});
	}

	logger.info("Request log queue processor stopped");
}
