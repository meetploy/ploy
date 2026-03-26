import { closeRedisClient } from "@meetploy/cache";
import { closeDatabase } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { executeJob, JOBS } from "./jobs/registry.js";
import { stopAllProcesses } from "./services/process-manager.js";
import { acquireLock, releaseLock } from "./utils/lock.js";

import type { WorkerJob } from "./jobs/types.js";

const workerState = {
	isRunning: false,
	shouldStop: false,
	isShuttingDown: false,
	activeJobCount: 0,
};

const MAX_CONCURRENT_JOBS = parseInt(
	process.env.MAX_CONCURRENT_JOBS ?? "3",
	10,
);

export function getIsShuttingDown(): boolean {
	return workerState.isShuttingDown;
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

		await new Promise<void>((resolve) => {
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

	workerState.activeJobCount++;

	while (!workerState.shouldStop) {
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

			// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- value may change during await
			if (!workerState.shouldStop) {
				await sleep(job.intervalMs);
			}
		} catch (error) {
			logger.error(
				`Error in job loop: ${job.name}`,
				error instanceof Error ? error : new Error(String(error)),
			);

			// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- value may change during await
			if (!workerState.shouldStop) {
				await sleep(job.intervalMs);
			}
		}
	}

	workerState.activeJobCount--;
	logger.info(`Job loop stopped: ${job.name}`);
}

async function sleep(ms: number): Promise<void> {
	await new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});
}

export async function startWorker(): Promise<void> {
	if (workerState.isRunning) {
		logger.info("Worker is already running");
		return;
	}

	workerState.isRunning = true;
	workerState.shouldStop = false;
	jobSemaphore = new Semaphore(MAX_CONCURRENT_JOBS);

	logger.info("Starting litestream worker...", {
		maxConcurrentJobs: MAX_CONCURRENT_JOBS,
		jobCount: JOBS.length,
		jobs: JOBS.map((j) => j.name),
	});

	const jobPromises = JOBS.map((job) => runJobLoop(job));

	await Promise.all(jobPromises);

	workerState.isRunning = false;
	logger.info("Worker stopped");
}

export async function stopWorker(): Promise<void> {
	if (!workerState.isRunning) {
		logger.info("Worker is not running");
		return;
	}

	logger.info("Stopping worker...");
	workerState.shouldStop = true;
	workerState.isShuttingDown = true;

	logger.info("Stopping all litestream processes...");
	await stopAllProcesses();

	const pollInterval = 100;
	const maxWaitTime = 15000;
	const startTime = Date.now();

	// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- value may change during await
	while (workerState.activeJobCount > 0 && workerState.isRunning) {
		if (Date.now() - startTime > maxWaitTime) {
			logger.warn("Worker stop timeout exceeded, forcing shutdown", {
				activeJobCount: workerState.activeJobCount,
			});
			break;
		}
		await sleep(pollInterval);
	}

	jobSemaphore = null;

	try {
		await Promise.all([closeDatabase(), closeRedisClient()]);
		logger.info("All connections closed successfully");
	} catch (error) {
		logger.error(
			"Error closing connections",
			error instanceof Error ? error : new Error(String(error)),
		);
	}

	logger.info("Worker stopped gracefully");
}
