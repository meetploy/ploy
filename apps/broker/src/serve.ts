import { serve } from "@hono/node-server";
import { Hono } from "hono";

import { setQueryTags } from "@meetploy/db";
import {
	createRequestObservabilityMiddleware,
	createTracingMiddleware,
	initializeInstrumentation,
	shutdownInstrumentation,
} from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";

import { startCronPolling } from "./cron-polling.js";
import { startQueuePolling } from "./queue-polling.js";
import { cacheRoutes } from "./routes/cache.js";
import { fsRoutes } from "./routes/fs.js";
import { queueRoutes } from "./routes/queue.js";
import { stateRoutes } from "./routes/state.js";
import { timerRoutes } from "./routes/timer.js";
import { workflowRoutes } from "./routes/workflow.js";
import { startTimerPolling } from "./timer-polling.js";
import { startWorkflowPolling } from "./workflow-polling.js";

const app = new Hono();
setQueryTags({ application: "broker", framework: "drizzle", db_driver: "pg" });
const sdk = initializeInstrumentation({
	serviceName: process.env.OTEL_SERVICE_NAME ?? "ploy-broker",
	projectId: process.env.GOOGLE_CLOUD_PROJECT,
});

app.use(
	"*",
	createTracingMiddleware({
		serviceName: "ploy-broker",
		ignoredPaths: ["/"],
	}),
);
app.use("*", createRequestObservabilityMiddleware());

// Health check
app.get("/", (c) => c.text("Broker Service OK"));

// Mount routes
app.route("/cache", cacheRoutes);
app.route("/state", stateRoutes);
app.route("/fs", fsRoutes);
app.route("/queue", queueRoutes);
app.route("/workflow", workflowRoutes);
app.route("/timer", timerRoutes);

// Start background polling and capture cleanup functions
const cleanupWorkflowPolling = startWorkflowPolling();
const cleanupQueuePolling = startQueuePolling();
const cleanupCronPolling = startCronPolling();
const cleanupTimerPolling = startTimerPolling();

const port = Number(process.env.PORT) || 4005;
logger.info("Broker service starting", { port });

const server = serve({
	port,
	fetch: app.fetch,
});

// Graceful shutdown handling
async function gracefulShutdown(signal: string) {
	logger.info(`${signal} received, starting graceful shutdown`);

	// Stop accepting new requests
	server.close();

	// Stop polling and wait for in-flight work to complete
	await Promise.all([
		cleanupWorkflowPolling(),
		cleanupQueuePolling(),
		cleanupCronPolling(),
		cleanupTimerPolling(),
	]);
	await shutdownInstrumentation(sdk);

	logger.info("Graceful shutdown complete");
	process.exit(0);
}

process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => void gracefulShutdown("SIGINT"));
