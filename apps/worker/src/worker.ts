import {
	closeRedisClient,
	isWorkerProcessEnabled,
	WORKER_PROCESS_TOGGLES_TTL_MS,
} from "@meetploy/cache";
import { closeDatabase } from "@meetploy/db";
import { runBackgroundTask } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";

import { startDiagnostics, stopDiagnostics } from "./diagnostics.js";
import { EDGE_TLS_JOBS, executeJob, JOBS } from "./jobs/registry.js";
import { waitForJobRun } from "./jobs/wake.js";
import {
	startAIUsageQueueProcessor,
	stopAIUsageQueueProcessor,
} from "./processors/ai-usage-queue-processor.js";
import {
	startDbUsageLogQueueProcessor,
	stopDbUsageLogQueueProcessor,
} from "./processors/db-usage-log-queue-processor.js";
import {
	startLiveLogQueueProcessor,
	stopLiveLogQueueProcessor,
} from "./processors/live-log-queue-processor.js";
import {
	startRequestCounterProcessor,
	stopRequestCounterProcessor,
} from "./processors/request-counter-processor.js";
import {
	startRequestLogQueueProcessor,
	stopRequestLogQueueProcessor,
} from "./processors/request-log-queue-processor.js";
import { acquireLock, releaseLock, renewLock } from "./utils/lock.js";

import type { WorkerJob } from "./jobs/types.js";

let isWorkerRunning = false;
let shouldStop = false;
let isShuttingDown = false;
let activeJobCount = 0;
let stopController = new AbortController();

/**
 * `edge-tls` runs only the edge certificate jobs, with credentials the general
 * worker does not get; anything else is the general worker.
 */
const EDGE_TLS_MODE = process.env.WORKER_MODE === "edge-tls";

const MAX_CONCURRENT_JOBS = parseInt(
	process.env.MAX_CONCURRENT_JOBS ?? "3",
	10,
);

/** Comfortably inside the lock's 5-minute expiry. */
const LOCK_HEARTBEAT_INTERVAL_MS = 60_000;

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

function getShouldStop(): boolean {
	return shouldStop;
}

async function runJobLoop(job: WorkerJob): Promise<void> {
	logger.info(`Starting job loop: ${job.name}`, {
		intervalMs: job.intervalMs,
		lockKey: job.lockKey,
	});

	activeJobCount++;

	let loggedDisabled = false;

	while (!getShouldStop()) {
		try {
			// Kill switch, flipped from the admin dashboard and cached for a few
			// seconds. Checked before the lock so a disabled job does not keep
			// taking the lock away from the instances that are still running.
			if (!(await isWorkerProcessEnabled(job.name))) {
				if (!loggedDisabled) {
					logger.warn(`Job ${job.name} is disabled, skipping`);
					loggedDisabled = true;
				}
				await waitUnlessStopping(
					job,
					Math.min(job.intervalMs, WORKER_PROCESS_TOGGLES_TTL_MS),
				);
				continue;
			}

			if (loggedDisabled) {
				logger.info(`Job ${job.name} is enabled again, resuming`);
				loggedDisabled = false;
			}

			// The local permit is taken before the cluster-wide lock. The other way
			// round, an instance queued behind a local permit would hold the lock the
			// whole time and stop every other instance from running this job.
			if (jobSemaphore) {
				await jobSemaphore.acquire();
			}

			try {
				const lockOwner = await acquireLock(job.lockKey);

				if (!lockOwner) {
					logger.debug(`Job ${job.name} - lock held by another instance`);
					await waitUnlessStopping(job, job.intervalMs);
					continue;
				}

				// Keep the lock alive for as long as the job is genuinely running, so
				// a slow-but-healthy job is not taken over mid-flight.
				const heartbeat = setInterval(() => {
					void renewLock(job.lockKey, lockOwner).catch((error: unknown) => {
						logger.warn(`Failed to renew lock for job ${job.name}`, { error });
					});
				}, LOCK_HEARTBEAT_INTERVAL_MS);

				try {
					await runBackgroundTask(
						{ serviceName: "ploy-worker", action: job.name },
						() => executeJob(job),
					);
				} finally {
					clearInterval(heartbeat);
					await releaseLock(job.lockKey, lockOwner);
				}
			} finally {
				if (jobSemaphore) {
					jobSemaphore.release();
				}
			}

			if (!getShouldStop()) {
				await waitUnlessStopping(job, job.intervalMs);
			}
		} catch (error) {
			logger.error(
				`Error in job loop: ${job.name}`,
				error instanceof Error ? error : new Error(String(error)),
			);

			if (!getShouldStop()) {
				await waitUnlessStopping(job, job.intervalMs);
			}
		}
	}

	activeJobCount--;
	logger.info(`Job loop stopped: ${job.name}`);
}

async function sleep(ms: number): Promise<void> {
	await new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});
}

/**
 * Waits between job runs, but returns as soon as the worker is stopping. An
 * idle loop would otherwise sleep out its full interval (up to an hour) and
 * hold up shutdown until stopWorker's timeout, past Kubernetes' grace period,
 * so the pod is killed before the log processors flush. It also returns when
 * a run of the job is requested (see requestJobRun).
 */
async function waitUnlessStopping(job: WorkerJob, ms: number): Promise<void> {
	await waitForJobRun(job.name, ms, stopController.signal);
}

export async function startWorker(): Promise<void> {
	if (isWorkerRunning) {
		logger.info("Worker is already running");
		return;
	}

	isWorkerRunning = true;
	shouldStop = false;
	stopController = new AbortController();
	jobSemaphore = new Semaphore(MAX_CONCURRENT_JOBS);

	const jobs = EDGE_TLS_MODE ? EDGE_TLS_JOBS : JOBS;

	logger.info("Starting worker application...", {
		mode: EDGE_TLS_MODE ? "edge-tls" : "default",
		maxConcurrentJobs: MAX_CONCURRENT_JOBS,
		jobCount: jobs.length,
		jobs: jobs.map((j) => j.name),
	});

	if (!EDGE_TLS_MODE) {
		// Start the log stream processors. These consume Redis stream consumer
		// groups, which already distribute entries safely across instances, so
		// they run outside the lock-based job loops.
		await startLiveLogQueueProcessor();
		await startRequestLogQueueProcessor();
		startRequestCounterProcessor();
		await startDbUsageLogQueueProcessor();
		try {
			await startDiagnostics();
		} catch (error) {
			logger.error(
				"Diagnostic consumer startup failed",
				error instanceof Error ? error : new Error(String(error)),
			);
		}
		startAIUsageQueueProcessor();
	}

	const jobPromises = jobs.map((job) => runJobLoop(job));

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
	stopController.abort();

	// While the jobs finish, so that it takes no time of its own.
	const requestCountersStopped = stopRequestCounterProcessor();

	const pollInterval = 100;
	// Below the pod's 15s terminationGracePeriodSeconds, leaving time to flush
	// the log processors and close connections.
	const maxWaitTime = 10_000;
	const startTime = Date.now();

	while (activeJobCount > 0) {
		if (Date.now() - startTime > maxWaitTime) {
			logger.warn("Worker stop timeout exceeded, forcing shutdown", {
				activeJobCount,
			});
			break;
		}
		await sleep(pollInterval);
	}

	jobSemaphore = null;

	// Stop the log stream processors and flush remaining entries before
	// closing connections.
	try {
		if (!EDGE_TLS_MODE) {
			await stopLiveLogQueueProcessor();
			await stopRequestLogQueueProcessor();
			await requestCountersStopped;
			await stopDbUsageLogQueueProcessor();
			await stopDiagnostics();
			await stopAIUsageQueueProcessor();
		}
	} catch (error) {
		logger.error(
			"Error stopping log stream processors",
			error instanceof Error ? error : new Error(String(error)),
		);
	}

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
