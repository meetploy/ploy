import { closeRedisClient } from "@meetploy/cache";
import { closeDatabase } from "@meetploy/db";
import { runBackgroundTask } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";

import { checkCancelledDeployments } from "./services/cancel-manager.js";
import {
	inFlightDeploymentCount,
	processPendingDeployments,
} from "./services/deployment-processor.js";
import { cancelAllBuilds } from "./services/executor/sandbox.js";
import { failInterruptedDeployments } from "./services/interrupted-deployments.js";
import {
	isShutdownRequested,
	requestShutdown,
	runningDeployments,
	Semaphore,
	stopAcceptingDeployments,
	type ShutdownCause,
} from "./services/lock-manager.js";
import {
	cleanupDeletedProjects,
	stopProjectCleanup,
} from "./services/project-cleanup.js";
import { processPendingSourceMigrations } from "./services/source-migration-processor.js";
import { checkDeploymentTimeouts } from "./services/timeout-manager.js";
import { setBuildLogSink } from "./utils/add-log-entry.js";
import { setShutdownProbe } from "./utils/exec-stream.js";
import { killAllActiveProcesses } from "./utils/exec-stream.js";
import {
	startLogQueueProcessor,
	stopLogQueueProcessor,
} from "./utils/log-queue-processor.js";
import { publishBuildLog } from "./utils/publish-build-log.js";

// Re-export functions needed by other modules
export {
	acquireLock,
	hasErrorCode,
	releaseLock,
} from "./services/lock-manager.js";
export { checkDeploymentTimeouts } from "./services/timeout-manager.js";
export { processPendingDeployments } from "./services/deployment-processor.js";

// Max concurrent builds on hardware we run (the builder host, or self-hosted
// Docker sandboxes). Builds on a hosted provider (Boat) are not capped.
const MAX_CONCURRENT_DEPLOYMENTS = process.env.MAX_CONCURRENT_DEPLOYMENTS
	? parseInt(process.env.MAX_CONCURRENT_DEPLOYMENTS, 10)
	: 3;

// How long a builder stopped by SIGTERM (rollout, scale-down) lets running
// deployments finish before aborting them, while other builders take the new
// ones. Aborting fails each deployment and starts it over elsewhere. Off by
// default: only enable it where the process manager waits that long before
// killing the builder (Docker and supervisord wait 10s).
const BUILD_DRAIN_TIMEOUT_MS = Number(
	process.env.BUILDER_BUILD_DRAIN_TIMEOUT_MS ?? 0,
);

// How long aborted jobs get to stop their sandboxes and fail themselves before
// the worker fails whatever is left. BUILD_DRAIN_TIMEOUT_MS plus this, plus
// stopping the sandboxes, must stay below the pod's
// terminationGracePeriodSeconds.
const SHUTDOWN_DRAIN_MS = Number(
	process.env.BUILDER_SHUTDOWN_DRAIN_MS ?? 60_000,
);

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
let drainAborted = false;

/** Lets running deployments finish; pending ones stay queued for others. */
async function drainRunningBuilds(): Promise<void> {
	stopAcceptingDeployments();
	// Jobs leave runningDeployments before releasing their locks, so wait on
	// the dispatched jobs: exiting earlier would leave their branches locked.
	if (BUILD_DRAIN_TIMEOUT_MS <= 0 || inFlightDeploymentCount() === 0) {
		return;
	}
	logger.info("Waiting for running deployments to finish before stopping", {
		count: inFlightDeploymentCount(),
		timeoutMs: BUILD_DRAIN_TIMEOUT_MS,
	});
	const deadline = Date.now() + BUILD_DRAIN_TIMEOUT_MS;
	while (
		inFlightDeploymentCount() > 0 &&
		Date.now() < deadline &&
		!drainAborted
	) {
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	logger.info("Finished waiting for running deployments", {
		remaining: inFlightDeploymentCount(),
	});
}

/**
 * Ends a drain early: the deployments still running are aborted. Records the
 * cause first so a crash isn't reported as a restart, which would exempt the
 * deployment from the automatic redeploy limit.
 */
export function abortDrain(cause: ShutdownCause): void {
	requestShutdown(cause);
	drainAborted = true;
}

async function cancelRunningBuilds(cause: ShutdownCause): Promise<void> {
	logger.info("Cancelling all running builds", {
		count: runningDeployments.size,
	});

	isShuttingDown = true;
	requestShutdown(cause);
	killAllActiveProcesses();
	// Each aborted job stops its build sandbox, fails its deployment and
	// releases its locks. Stopping a sandbox can take minutes when the sandbox
	// service is itself restarting, so don't wait for it past the drain budget.
	void cancelAllBuilds().catch((error: unknown) =>
		logger.error(
			"Error aborting running builds",
			error instanceof Error ? error : new Error(String(error)),
		),
	);
	const deadline = Date.now() + SHUTDOWN_DRAIN_MS;
	while (runningDeployments.size > 0 && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	// Exiting with a deployment still registered would leave it "building" and
	// its branch locked until the lease expires with the deployment timeout.
	const failed = await failInterruptedDeployments();

	logger.info("All running builds cancelled", { failed });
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
			// A draining builder only finishes its running deployments.
			const draining = isShutdownRequested();
			if (!draining) {
				await runBackgroundTask(
					{ serviceName: "ploy-builder", action: "process-deployments" },
					() => processPendingDeployments(deploymentSemaphore),
				);
			}

			// Stop any in-progress builds that were canceled via the API.
			await runBackgroundTask(
				{ serviceName: "ploy-builder", action: "check-cancellations" },
				checkCancelledDeployments,
			);

			if (!draining) {
				// Remove storage files and rows of soft-deleted projects.
				await runBackgroundTask(
					{ serviceName: "ploy-builder", action: "cleanup-projects" },
					cleanupDeletedProjects,
				);

				// Copy repository history for queued source moves.
				await runBackgroundTask(
					{ serviceName: "ploy-builder", action: "source-migrations" },
					processPendingSourceMigrations,
				);
			}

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

export async function stopWorker(
	cause: ShutdownCause = "signal",
	{ drain = false }: { drain?: boolean } = {},
): Promise<void> {
	if (!isWorkerRunning) {
		logger.info("Worker is not running");
		return;
	}

	logger.info("Stopping worker...", { drain });
	if (drain && cause === "signal") {
		await drainRunningBuilds();
	}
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
		await cancelRunningBuilds(cause);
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

	await stopProjectCleanup();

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

setBuildLogSink(publishBuildLog);
setShutdownProbe(getIsShuttingDown);
