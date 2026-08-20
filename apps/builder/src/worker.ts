import { closeRedisClient } from "@meetploy/cache";
import { closeDatabase, db, DeploymentStatus, eq, tables } from "@meetploy/db";
import { runBackgroundTask } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";

import { checkCancelledDeployments } from "./services/cancel-manager.js";
import { processPendingDeployments } from "./services/deployment-processor.js";
import {
	releaseLock,
	runningDeployments,
	Semaphore,
} from "./services/lock-manager.js";
import { cleanupDeletedProjects } from "./services/project-cleanup.js";
import { checkDeploymentTimeouts } from "./services/timeout-manager.js";
import { killAllActiveProcesses } from "./utils/exec-stream.js";
import {
	startLogQueueProcessor,
	stopLogQueueProcessor,
} from "./utils/log-queue-processor.js";

// Re-export functions needed by other modules
export {
	acquireLock,
	hasErrorCode,
	releaseLock,
} from "./services/lock-manager.js";
export { checkDeploymentTimeouts } from "./services/timeout-manager.js";
export { processPendingDeployments } from "./services/deployment-processor.js";

// Max concurrent deployments configuration
const MAX_CONCURRENT_DEPLOYMENTS = process.env.MAX_CONCURRENT_DEPLOYMENTS
	? parseInt(process.env.MAX_CONCURRENT_DEPLOYMENTS, 10)
	: 3;

let isWorkerRunning = false;
let shouldStop = false;
let isShuttingDown = false;

export function getIsShuttingDown(): boolean {
	return isShuttingDown;
}

let minutelyIntervalId: NodeJS.Timeout | null = null;
let aggregatedIntervalId: NodeJS.Timeout | null = null;
let timeoutCheckIntervalId: NodeJS.Timeout | null = null;
let deploymentSemaphore: Semaphore | null = null;

async function cancelRunningBuilds(): Promise<void> {
	logger.info("Cancelling all running builds", {
		count: runningDeployments.size,
	});

	isShuttingDown = true;
	killAllActiveProcesses();

	const deploymentsToCancel = Array.from(runningDeployments.values());

	for (const deployment of deploymentsToCancel) {
		try {
			logger.info("Cancelling deployment", {
				deploymentId: deployment.deploymentId,
			});

			await db
				.update(tables.deployment)
				.set({
					status: DeploymentStatus.PENDING,
				})
				.where(eq(tables.deployment.id, deployment.deploymentId));

			if (deployment.branchLockKey && deployment.branchLockOwner) {
				try {
					await releaseLock(
						deployment.branchLockKey,
						deployment.branchLockOwner,
					);
					logger.info("Released branch lock for cancelled deployment", {
						deploymentId: deployment.deploymentId,
						branchLockKey: deployment.branchLockKey,
					});
				} catch (error) {
					logger.error(
						"Failed to release branch lock for cancelled deployment",
						error instanceof Error ? error : new Error(String(error)),
					);
				}
			}

			try {
				await releaseLock(deployment.lockKey, deployment.lockOwner);
				logger.info("Released deployment lock for cancelled deployment", {
					deploymentId: deployment.deploymentId,
					lockKey: deployment.lockKey,
				});
			} catch (error) {
				logger.error(
					"Failed to release deployment lock for cancelled deployment",
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		} catch (error) {
			logger.error(
				"Failed to cancel deployment",
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}

	runningDeployments.clear();

	logger.info("All running builds cancelled");
}

export async function startWorker() {
	if (isWorkerRunning) {
		logger.info("Worker is already running");
		return;
	}

	isWorkerRunning = true;
	shouldStop = false;
	deploymentSemaphore = new Semaphore(MAX_CONCURRENT_DEPLOYMENTS);
	logger.info("Starting worker application...", {
		maxConcurrentDeployments: MAX_CONCURRENT_DEPLOYMENTS,
	});

	try {
		await runBackgroundTask(
			{ serviceName: "ploy-builder", action: "check-deployment-timeouts" },
			checkDeploymentTimeouts,
		);
		logger.info("Initial timeout check completed successfully");
	} catch (error) {
		logger.error(
			"Initial timeout check failed",
			error instanceof Error ? error : new Error(String(error)),
		);
	}

	timeoutCheckIntervalId = setInterval(() => {
		runBackgroundTask(
			{ serviceName: "ploy-builder", action: "check-deployment-timeouts" },
			checkDeploymentTimeouts,
		).catch((error) => {
			logger.error(
				"Error in timeout checker",
				error instanceof Error ? error : new Error(String(error)),
			);
		});
	}, 60000);

	logger.info("Timeout checker started");

	await startLogQueueProcessor();

	while (!shouldStop) {
		try {
			await runBackgroundTask(
				{ serviceName: "ploy-builder", action: "process-deployments" },
				() => processPendingDeployments(deploymentSemaphore),
			);

			// Stop any in-progress builds that were canceled via the API.
			await runBackgroundTask(
				{ serviceName: "ploy-builder", action: "check-cancellations" },
				checkCancelledDeployments,
			);

			// Remove storage files and rows of soft-deleted projects.
			await runBackgroundTask(
				{ serviceName: "ploy-builder", action: "cleanup-projects" },
				cleanupDeletedProjects,
			);

			if (!shouldStop) {
				await new Promise((resolve) => {
					setTimeout(resolve, 1000);
				});
			}
		} catch (error) {
			logger.error(
				"Error in deployment processor",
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

	if (timeoutCheckIntervalId) {
		clearInterval(timeoutCheckIntervalId);
		timeoutCheckIntervalId = null;
		logger.info("Timeout checker stopped");
	}

	try {
		await cancelRunningBuilds();
	} catch (error) {
		logger.error(
			"Error cancelling running builds",
			error instanceof Error ? error : new Error(String(error)),
		);
	}

	const pollInterval = 100;
	const maxWaitTime = 15000; // 15 seconds timeout
	const startTime = Date.now();

	while (isWorkerRunning) {
		if (Date.now() - startTime > maxWaitTime) {
			logger.warn("Worker stop timeout exceeded, forcing shutdown");
			break;
		}
		await new Promise((resolve) => {
			setTimeout(resolve, pollInterval);
		});
	}

	// Reset semaphore
	deploymentSemaphore = null;

	// Stop log queue processor and flush remaining logs
	try {
		await stopLogQueueProcessor();
	} catch (error) {
		logger.error(
			"Error stopping log queue processor",
			error instanceof Error ? error : new Error(String(error)),
		);
	}

	// Close database and Redis connections
	try {
		await Promise.all([closeDatabase(), closeRedisClient()]);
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
