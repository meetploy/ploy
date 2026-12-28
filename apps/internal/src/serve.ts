import { serve, type ServerType } from "@hono/node-server";

import {
	closeDatabase,
	setQueryTags,
	validateEncryptionKey,
} from "@meetploy/db";
import {
	initializeInstrumentation,
	shutdownInstrumentation,
} from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";

import { app } from "./index.js";
import { redisClient } from "./redis.js";
import { drainDeploymentResolver } from "./services/deployment-resolver.js";
import { startSignInRecordCleanup } from "./services/sign-in-record-cleanup.js";

import type { NodeSDK } from "@opentelemetry/sdk-node";

let sdk: NodeSDK | null = null;

async function startServer() {
	validateEncryptionKey();
	const port = Number(process.env.PORT) || 4003;
	const hostname = process.env.HOST ?? "127.0.0.1";
	setQueryTags({
		application: "internal",
		framework: "drizzle",
		db_driver: "pg",
	});
	logger.info("Starting server", { port });

	try {
		sdk = initializeInstrumentation({
			serviceName: process.env.OTEL_SERVICE_NAME ?? "ploy-internal",
			projectId: process.env.GOOGLE_CLOUD_PROJECT,
			followRequestLogs: true,
		});
	} catch (error) {
		logger.error("Failed to initialize instrumentation", error as Error);
	}

	startSignInRecordCleanup();

	logger.info("Server listening", { hostname, port });

	return serve({
		hostname,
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

		logger.info("Draining deployment resolver background work");
		await drainDeploymentResolver();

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
