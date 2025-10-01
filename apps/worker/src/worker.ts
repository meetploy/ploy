import { closeRedisClient } from "@doku/cache";
import {
	and,
	closeCachedDatabase,
	closeDatabase,
	db,
	eq,
	lt,
	tables,
} from "@doku/db";
import { logger } from "@doku/logger";

const LOCK_DURATION_MINUTES = 5;

export function hasErrorCode(error: unknown): error is { code: string } {
	return (
		error !== null &&
		typeof error === "object" &&
		"code" in error &&
		typeof (error as any).code === "string"
	);
}

export async function acquireLock(key: string): Promise<boolean> {
	const lockExpiry = new Date(Date.now() - LOCK_DURATION_MINUTES * 60 * 1000);

	try {
		await db.transaction(async (tx) => {
			// First, delete any expired locks with the same key
			await tx
				.delete(tables.lock)
				.where(
					and(eq(tables.lock.key, key), lt(tables.lock.updatedAt, lockExpiry)),
				);

			// Then try to insert the new lock
			try {
				await tx.insert(tables.lock).values({
					key,
				});
			} catch (insertError) {
				// If the insert failed due to a unique constraint violation within the transaction,
				// another process holds the lock - throw a special error to be caught outside
				const actualError = (insertError as any)?.cause || insertError;
				if (hasErrorCode(actualError) && actualError.code === "23505") {
					throw new Error("LOCK_EXISTS");
				}
				throw insertError;
			}
		});

		return true;
	} catch (error) {
		// If we threw our special error, return false
		if (error instanceof Error && error.message === "LOCK_EXISTS") {
			return false;
		}
		// Re-throw unexpected errors so they can be handled upstream
		throw error;
	}
}

// eslint-disable-next-line no-unused-vars
async function releaseLock(key: string): Promise<void> {
	await db.delete(tables.lock).where(eq(tables.lock.key, key));
}

export async function processQueue(): Promise<void> {
	// todo implement
}

let isWorkerRunning = false;
let shouldStop = false;
let minutelyIntervalId: NodeJS.Timeout | null = null;
let aggregatedIntervalId: NodeJS.Timeout | null = null;

export async function startWorker() {
	if (isWorkerRunning) {
		logger.info("Worker is already running");
		return;
	}

	isWorkerRunning = true;
	shouldStop = false;
	logger.info("Starting worker application...");

	// eslint-disable-next-line no-unmodified-loop-condition
	while (!shouldStop) {
		try {
			await processQueue();

			if (!shouldStop) {
				await new Promise((resolve) => {
					setTimeout(resolve, 1000);
				});
			}
		} catch (error) {
			logger.error(
				"Error in log queue worker",
				error instanceof Error ? error : new Error(String(error)),
			);
			if (!shouldStop) {
				await new Promise((resolve) => {
					setTimeout(resolve, 5000);
				});
			}
		}
	}

	isWorkerRunning = false;
	logger.info("Worker stopped");
}

export async function stopWorker(): Promise<void> {
	if (!isWorkerRunning) {
		logger.info("Worker is not running");
		return;
	}

	logger.info("Stopping worker...");
	shouldStop = true;

	// Stop statistics calculator intervals
	if (minutelyIntervalId) {
		clearInterval(minutelyIntervalId);
		minutelyIntervalId = null;
		logger.info("Minutely history calculator stopped");
	}

	if (aggregatedIntervalId) {
		clearInterval(aggregatedIntervalId);
		aggregatedIntervalId = null;
		logger.info("Aggregated statistics calculator stopped");
	}

	const pollInterval = 100;
	const maxWaitTime = 15000; // 15 seconds timeout
	const startTime = Date.now();

	// eslint-disable-next-line no-unmodified-loop-condition
	while (isWorkerRunning) {
		if (Date.now() - startTime > maxWaitTime) {
			logger.warn("Worker stop timeout exceeded, forcing shutdown");
			break;
		}
		await new Promise((resolve) => {
			setTimeout(resolve, pollInterval);
		});
	}

	// Close database and Redis connections
	try {
		await Promise.all([
			closeDatabase(),
			closeCachedDatabase(),
			closeRedisClient(),
		]);
		logger.info("All connections closed successfully");
	} catch (error) {
		logger.error(
			"Error closing connections",
			error instanceof Error ? error : new Error(String(error)),
		);
		// Don't throw here to allow graceful shutdown to continue
	}

	logger.info("Worker stopped gracefully");
}
