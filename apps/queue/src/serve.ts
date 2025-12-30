import { serve, type ServerType } from "@hono/node-server";

import { closeDatabase } from "@ploy/db";
import { logger } from "@ploy/logger";

import { app } from "./index.js";
import { MessageProcessor } from "./services/message-processor.js";
import { WorkflowEngine } from "./services/workflow-engine.js";

let messageProcessor: MessageProcessor | null = null;
let workflowEngine: WorkflowEngine | null = null;

async function startServer() {
	const port = Number(process.env.QUEUE_SERVICE_PORT) || 4005;

	logger.info("Queue Service starting", { port });

	// Start message processor
	messageProcessor = new MessageProcessor();
	await messageProcessor.start();
	logger.info("Message processor started");

	// Start workflow engine
	workflowEngine = new WorkflowEngine();
	await workflowEngine.start();
	logger.info("Workflow engine started");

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
		// Stop processors first
		if (messageProcessor) {
			logger.info("Stopping message processor");
			await messageProcessor.stop();
			logger.info("Message processor stopped");
		}

		if (workflowEngine) {
			logger.info("Stopping workflow engine");
			await workflowEngine.stop();
			logger.info("Workflow engine stopped");
		}

		logger.info("Closing HTTP server");
		await closeServer(server);
		logger.info("HTTP server closed");

		logger.info("Closing database connection");
		await closeDatabase();
		logger.info("Database connection closed");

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
		process.on("SIGTERM", () => gracefulShutdown("SIGTERM", server));
		process.on("SIGINT", () => gracefulShutdown("SIGINT", server));

		process.on("uncaughtException", (error) => {
			logger.error("Uncaught exception", error);
			process.exit(1);
		});

		process.on("unhandledRejection", (reason, promise) => {
			logger.error("Unhandled rejection", { promise, reason });
			process.exit(1);
		});
	})
	.catch((error) => {
		logger.error(
			"Failed to start server",
			error instanceof Error ? error : new Error(String(error)),
		);
		process.exit(1);
	});
