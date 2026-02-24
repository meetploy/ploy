import { serve } from "@hono/node-server";
import { Hono } from "hono";

import { logger } from "@meetploy/logger";

import { startTimerPolling } from "./timer-polling.js";
import { startQueuePolling } from "./queue-polling.js";
import { timerRoutes } from "./routes/timer.js";
import { cacheRoutes } from "./routes/cache.js";
import { cacheKvRoutes } from "./routes/cache-kv.js";
import { stateRoutes } from "./routes/state.js";
import { fsRoutes } from "./routes/fs.js";
import { queueRoutes } from "./routes/queue.js";
import { workflowRoutes } from "./routes/workflow.js";
import { startWorkflowPolling } from "./workflow-polling.js";

const app = new Hono();

// Health check
app.get("/", (c) => c.text("Broker Service OK"));

// Mount routes
app.route("/cache", cacheRoutes);
app.route("/state", stateRoutes);
app.route("/fs", fsRoutes);
app.route("/queue", queueRoutes);
app.route("/workflow", workflowRoutes);
app.route("/timer", timerRoutes);

// Start background polling
startWorkflowPolling();
startQueuePolling();
startTimerPolling();

const port = Number(process.env.PORT) || 4005;
logger.info("Broker service starting", { port });

serve({
	port,
	fetch: app.fetch,
});

// KV wire protocol server for native workerd KvNamespace bindings.
// Runs on a separate port since KV requests arrive at the root path.
const kvApp = new Hono();
kvApp.route("/", cacheKvRoutes);

const kvPort = Number(process.env.CACHE_KV_PORT) || 4006;
logger.info("Broker cache-kv service starting", { port: kvPort });

serve({
	port: kvPort,
	fetch: kvApp.fetch,
});
