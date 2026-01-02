import { consumeLogEntries, getLogQueueLength } from "@ploy/cache";
import { db, tables } from "@ploy/db";
import { logger } from "@ploy/logger";

import type { DeploymentLogLevel } from "@ploy/db";

const LOG_BATCH_SIZE = 100;
const LOG_PROCESS_INTERVAL_MS = 1000;

let processorIntervalId: ReturnType<typeof setInterval> | null = null;
let isProcessing = false;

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

		// Get unique deployment IDs from the entries
		const deploymentIds = [...new Set(entries.map((e) => e.deploymentId))];

		// Verify which deployments still exist to avoid FK constraint violations
		const existingDeployments = await db.query.deployment.findMany({
			where: {
				id: { in: deploymentIds },
			},
			columns: {
				id: true,
			},
		});

		const existingDeploymentIds = new Set(existingDeployments.map((d) => d.id));

		// Filter out entries for deleted deployments
		const validEntries = entries.filter((entry) =>
			existingDeploymentIds.has(entry.deploymentId),
		);

		const skippedCount = entries.length - validEntries.length;
		if (skippedCount > 0) {
			logger.warn("Skipped log entries for deleted deployments", {
				skippedCount,
				totalEntries: entries.length,
			});
		}

		if (validEntries.length === 0) {
			return 0;
		}

		const values = validEntries.map((entry) => ({
			id: entry.id,
			deploymentId: entry.deploymentId,
			level: entry.level as DeploymentLogLevel,
			message: entry.message,
			command: entry.command,
			createdAt: new Date(entry.createdAt),
		}));

		await db.insert(tables.deploymentLog).values(values);
		totalProcessed = validEntries.length;

		logger.debug("Processed log entries from queue", {
			count: totalProcessed,
		});
	} catch (error) {
		logger.error(
			"Error processing log queue",
			error instanceof Error ? error : new Error(String(error)),
		);
	} finally {
		isProcessing = false;
	}

	return totalProcessed;
}

export function startLogQueueProcessor(): void {
	if (processorIntervalId !== null) {
		logger.info("Log queue processor is already running");
		return;
	}

	logger.info("Starting log queue processor...");

	processorIntervalId = setInterval(() => {
		processLogQueue().catch((error) => {
			logger.error(
				"Error in log queue processor interval",
				error instanceof Error ? error : new Error(String(error)),
			);
		});
	}, LOG_PROCESS_INTERVAL_MS);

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

	// Process remaining logs in queue before shutdown
	let remainingLogs = await getLogQueueLength();
	let totalFlushed = 0;

	while (remainingLogs > 0) {
		const processed = await processLogQueue();
		if (processed === 0) {
			break;
		}
		totalFlushed += processed;
		remainingLogs = await getLogQueueLength();
	}

	if (totalFlushed > 0) {
		logger.info("Flushed remaining log entries during shutdown", {
			count: totalFlushed,
		});
	}

	logger.info("Log queue processor stopped");
}
