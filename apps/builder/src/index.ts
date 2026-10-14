import { setQueryTags, validateEncryptionKey } from "@meetploy/db";
import {
	initializeInstrumentation,
	shutdownInstrumentation,
} from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";

import { missingGitHubOAuthConfig } from "./utils/github-oauth-config.js";
import { startWorker, stopWorker } from "./worker.js";

import type { ShutdownCause } from "./services/lock-manager.js";

export { processPendingDeployments } from "./worker.js";

let isShuttingDown = false;
validateEncryptionKey();
setQueryTags({ application: "builder", framework: "drizzle", db_driver: "pg" });
const sdk = initializeInstrumentation({
	serviceName: process.env.OTEL_SERVICE_NAME ?? "ploy-builder",
	projectId: process.env.GOOGLE_CLOUD_PROJECT,
});

async function gracefulShutdown(cause: ShutdownCause): Promise<void> {
	if (isShuttingDown) {
		return;
	}

	isShuttingDown = true;
	logger.info("Received shutdown signal, stopping worker...", { cause });

	try {
		await stopWorker(cause);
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
process.on("SIGTERM", () => void gracefulShutdown("signal"));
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
const missingOAuthConfig = missingGitHubOAuthConfig();
if (missingOAuthConfig.length > 0) {
	logger.error(
		"GitHub OAuth credentials missing; expired GitHub user tokens can't be refreshed and those deployments will fail",
		{ missing: missingOAuthConfig },
	);
}
startWorker().catch((error: unknown) => {
	logger.error(
		"Failed to start worker",
		error instanceof Error ? error : new Error(String(error)),
	);
	process.exit(1);
});
