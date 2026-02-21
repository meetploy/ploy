import { serve } from "@hono/node-server";
import { Hono } from "hono";

import { logger } from "@meetploy/logger";

import { startAlarmPolling } from "./alarm-polling.js";
import { startQueuePolling } from "./queue-polling.js";
import { alarmRoutes } from "./routes/alarm.js";
import { cacheRoutes } from "./routes/cache.js";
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
app.route("/alarm", alarmRoutes);

// Start background polling
startWorkflowPolling();
startQueuePolling();
startAlarmPolling();

const port = Number(process.env.PORT) || 4005;
logger.info("Broker service starting", { port });

serve({
	port,
	fetch: app.fetch,
});
