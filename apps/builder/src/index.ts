import { setQueryTags, validateEncryptionKey } from "@meetploy/db";
import {
	initializeInstrumentation,
	shutdownInstrumentation,
} from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";

import { abortDrain, startWorker, stopWorker } from "./worker.js";

import type { ShutdownCause } from "./services/lock-manager.js";

export { processPendingDeployments } from "./worker.js";

let isShuttingDown = false;
validateEncryptionKey();
setQueryTags({ application: "builder", framework: "drizzle", db_driver: "pg" });
const sdk = initializeInstrumentation({
	serviceName: process.env.OTEL_SERVICE_NAME ?? "ploy-builder",
	projectId: process.env.GOOGLE_CLOUD_PROJECT,
});

/**
 * SIGTERM (rollout, scale-down) lets running deployments finish first; SIGINT
 * and crashes abort them, also ending a drain already under way.
 */
async function gracefulShutdown(
	cause: ShutdownCause,
	{ drain = false }: { drain?: boolean } = {},
): Promise<void> {
	if (isShuttingDown) {
		if (!drain) {
			abortDrain(cause);
		}
		return;
	}

	isShuttingDown = true;
	logger.info("Received shutdown signal, stopping worker...", { cause, drain });

	try {
		await stopWorker(cause, { drain });
		await shutdownInstrumentation(sdk);
		logger.info("Worker stopped gracefully");
		process.exit(0);
	} catch (error) {
		logger.error(
			"Error during graceful shutdown",
			error instanceof Error ? error : new Error(String(error)),
		);
		process.exit(1);
	}
}

// Handle graceful shutdown
process.on("SIGTERM", () => void gracefulShutdown("signal", { drain: true }));
process.on("SIGINT", () => void gracefulShutdown("signal"));

// Handle uncaught exceptions
process.on("uncaughtException", (error) => {
	logger.error("Uncaught exception", error);
	void gracefulShutdown("crash");
});

process.on("unhandledRejection", (reason) => {
	logger.error(
		"Unhandled promise rejection",
		reason instanceof Error ? reason : new Error(String(reason)),
	);
	void gracefulShutdown("crash");
});

process.on("warning", (warning) => {
	logger.warn(warning.message, { name: warning.name, stack: warning.stack });
});

// Start the worker
logger.info("Starting worker application...");
startWorker().catch((error: unknown) => {
	logger.error(
		"Failed to start worker",
		error instanceof Error ? error : new Error(String(error)),
	);
	process.exit(1);
});
