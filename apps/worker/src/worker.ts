import { closeRedisClient } from "@meetploy/cache";
import { closeCachedDatabase, closeDatabase } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { executeJob, JOBS } from "./jobs/registry.js";
import { acquireLock, releaseLock } from "./utils/lock.js";

import type { WorkerJob } from "./jobs/types.js";

let isWorkerRunning = false;
let shouldStop = false;
let isShuttingDown = false;
let activeJobCount = 0;

const MAX_CONCURRENT_JOBS = parseInt(
	process.env.MAX_CONCURRENT_JOBS || "3",
	10,
);

export function getIsShuttingDown(): boolean {
	return isShuttingDown;
}

class Semaphore {
	private permits: number;
	private waiting: Array<() => void> = [];

	public constructor(permits: number) {
		this.permits = permits;
	}

	public async acquire(): Promise<void> {
		if (this.permits > 0) {
			this.permits--;
			return;
		}

		return await new Promise<void>((resolve) => {
			this.waiting.push(resolve);
		});
	}

	public release(): void {
		const nextResolve = this.waiting.shift();
		if (nextResolve) {
			nextResolve();
		} else {
			this.permits++;
		}
	}

	public getAvailablePermits(): number {
		return this.permits;
	}
}

let jobSemaphore: Semaphore | null = null;

async function runJobLoop(job: WorkerJob): Promise<void> {
	logger.info(`Starting job loop: ${job.name}`, {
		intervalMs: job.intervalMs,
		lockKey: job.lockKey,
	});

	activeJobCount++;

	// eslint-disable-next-line no-unmodified-loop-condition
	while (!shouldStop) {
		try {
			const lockAcquired = await acquireLock(job.lockKey);

			if (!lockAcquired) {
				logger.debug(`Job ${job.name} - lock held by another instance`);
				await sleep(job.intervalMs);
				continue;
			}

			try {
				if (jobSemaphore) {
					await jobSemaphore.acquire();
				}

				try {
					await executeJob(job);
				} finally {
					if (jobSemaphore) {
						jobSemaphore.release();
					}
				}
			} finally {
				await releaseLock(job.lockKey);
			}

			if (!shouldStop) {
				await sleep(job.intervalMs);
			}
		} catch (error) {
			logger.error(
				`Error in job loop: ${job.name}`,
				error instanceof Error ? error : new Error(String(error)),
			);

			if (!shouldStop) {
				await sleep(job.intervalMs);
			}
		}
	}

	activeJobCount--;
	logger.info(`Job loop stopped: ${job.name}`);
}

async function sleep(ms: number): Promise<void> {
	return await new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});
}

export async function startWorker(): Promise<void> {
	if (isWorkerRunning) {
		logger.info("Worker is already running");
		return;
	}

	isWorkerRunning = true;
	shouldStop = false;
	jobSemaphore = new Semaphore(MAX_CONCURRENT_JOBS);

	logger.info("Starting worker application...", {
		maxConcurrentJobs: MAX_CONCURRENT_JOBS,
		jobCount: JOBS.length,
		jobs: JOBS.map((j) => j.name),
	});

	const jobPromises = JOBS.map((job) => runJobLoop(job));

	await Promise.all(jobPromises);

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
	isShuttingDown = true;

	const pollInterval = 100;
	const maxWaitTime = 15000;
	const startTime = Date.now();

	// eslint-disable-next-line no-unmodified-loop-condition
	while (activeJobCount > 0 && isWorkerRunning) {
		if (Date.now() - startTime > maxWaitTime) {
			logger.warn("Worker stop timeout exceeded, forcing shutdown", {
				activeJobCount,
			});
			break;
		}
		await sleep(pollInterval);
	}

	jobSemaphore = null;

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
	}

	logger.info("Worker stopped gracefully");
}
