import { logger } from "@meetploy/logger";

import { startWorker, stopWorker } from "./worker.js";

let isShuttingDown = false;

async function gracefulShutdown(): Promise<void> {
	if (isShuttingDown) {
		return;
	}

	isShuttingDown = true;
	logger.info("Received shutdown signal, stopping litestream service...");

	try {
		await stopWorker();
		logger.info("Litestream service stopped gracefully");
		process.exit(0);
	} catch (error) {
		logger.error(
			"Error during graceful shutdown",
			error instanceof Error ? error : new Error(String(error)),
		);
		process.exit(1);
	}
}

process.on("SIGTERM", gracefulShutdown);
process.on("SIGINT", gracefulShutdown);

process.on("uncaughtException", (error) => {
	logger.error("Uncaught exception", error);
	gracefulShutdown();
});

process.on("unhandledRejection", (reason) => {
	logger.error(
		"Unhandled promise rejection",
		reason instanceof Error ? reason : new Error(String(reason)),
	);
	gracefulShutdown();
});

logger.info("Starting litestream service...");
startWorker().catch((error) => {
	logger.error(
		"Failed to start litestream service",
		error instanceof Error ? error : new Error(String(error)),
	);
	process.exit(1);
});
