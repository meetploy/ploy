import { serve, type ServerType } from "@hono/node-server";

import { closeDatabase } from "@meetploy/db";
import {
	initializeInstrumentation,
	shutdownInstrumentation,
} from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";

import { app } from "./index.js";
import { redisClient } from "./redis.js";
import {
	startAnalyticsAggregator,
	stopAnalyticsAggregator,
} from "./utils/analytics-aggregator.js";
import {
	startDbUsageLogQueueProcessor,
	stopDbUsageLogQueueProcessor,
} from "./utils/db-usage-log-queue-processor.js";
import {
	startLiveLogQueueProcessor,
	stopLiveLogQueueProcessor,
} from "./utils/live-log-queue-processor.js";
import {
	startRequestLogQueueProcessor,
	stopRequestLogQueueProcessor,
} from "./utils/request-log-queue-processor.js";

import type { NodeSDK } from "@opentelemetry/sdk-node";

let sdk: NodeSDK | null = null;

async function startOptionalBackgroundTask(
	name: string,
	start: () => Promise<void>,
): Promise<void> {
	try {
		await start();
	} catch (error) {
		logger.error(
			`Failed to start ${name}`,
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

async function startServer() {
	const port = Number(process.env.PORT) || 4003;
	console.log("Starting server on port", port);

	try {
		sdk = initializeInstrumentation({
			serviceName: process.env.OTEL_SERVICE_NAME ?? "ploy-internal",
			projectId: process.env.GOOGLE_CLOUD_PROJECT,
		});
	} catch (error) {
		logger.error("Failed to initialize instrumentation", error as Error);
	}

	await startOptionalBackgroundTask(
		"live log queue processor",
		startLiveLogQueueProcessor,
	);
	await startOptionalBackgroundTask(
		"request log queue processor",
		startRequestLogQueueProcessor,
	);
	await startOptionalBackgroundTask(
		"db usage log queue processor",
		startDbUsageLogQueueProcessor,
	);
	await startOptionalBackgroundTask(
		"analytics aggregator",
		startAnalyticsAggregator,
	);

	logger.info("Server listening", { port });

	return serve({
		port,
		fetch: app.fetch,
	});
}

let isShuttingDown = false;

const closeServer = (server: ServerType): Promise<void> => {
	return new Promise((resolve, reject) => {
		server.close((error) => {
			if (error) {
				reject(error);
			} else {
				resolve();
			}
		});
	});
};

const gracefulShutdown = async (signal: string, server: ServerType) => {
	if (isShuttingDown) {
		logger.info("Shutdown already in progress, ignoring signal", { signal });
		return;
	}

	isShuttingDown = true;
	logger.info("Starting graceful shutdown", { signal });

	try {
		logger.info("Closing HTTP server");
		await closeServer(server);
		logger.info("HTTP server closed");

		// Stop log queue processors and flush remaining logs
		logger.info("Stopping log queue processors");
		await stopLiveLogQueueProcessor();
		await stopRequestLogQueueProcessor();
		await stopDbUsageLogQueueProcessor();
		logger.info("Log queue processors stopped");

		// Stop analytics aggregator
		logger.info("Stopping analytics aggregator");
		await stopAnalyticsAggregator();
		logger.info("Analytics aggregator stopped");

		logger.info("Closing Redis connection");
		await redisClient.quit();
		logger.info("Redis connection closed");

		logger.info("Closing database connection");
		await closeDatabase();
		logger.info("Database connection closed");

		if (sdk) {
			await shutdownInstrumentation(sdk);
		}

		logger.info("Graceful shutdown completed");
		process.exit(0);
	} catch (error) {
		logger.error(
			"Error during graceful shutdown",
			error instanceof Error ? error : new Error(String(error)),
		);
		process.exit(1);
	}
};

startServer()
	.then((server) => {
		process.on("SIGTERM", () => {
			void gracefulShutdown("SIGTERM", server);
		});
		process.on("SIGINT", () => {
			void gracefulShutdown("SIGINT", server);
		});

		process.on("uncaughtException", (error) => {
			logger.error("Uncaught exception", error);
			process.exit(1);
		});

		process.on("unhandledRejection", (reason, promise) => {
			logger.error("Unhandled rejection", { promise, reason });
			process.exit(1);
		});

		process.on("warning", (warning) => {
			logger.warn(warning.message, {
				name: warning.name,
				stack: warning.stack,
			});
		});
	})
	.catch((error: unknown) => {
		logger.error(
			"Failed to start server",
			error instanceof Error ? error : new Error(String(error)),
		);
		process.exit(1);
	});
