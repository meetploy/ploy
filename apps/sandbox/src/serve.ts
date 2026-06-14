import { serve } from "@hono/node-server";
import { Hono } from "hono";

import { logger } from "@meetploy/logger";

import { dockerAvailable } from "./docker.js";
import { sandboxRoutes } from "./routes/sandboxes.js";

const app = new Hono();

// Health check
app.get("/", (c) => c.text("Sandbox Service OK"));

// Sandbox API (mirrors a subset of the Cloudflare Sandbox SDK)
app.route("/v1/sandboxes", sandboxRoutes);

const port = Number(process.env.PORT) || 4006;

void dockerAvailable().then((available) => {
	if (!available) {
		logger.warn(
			"Docker is not available — sandbox operations will fail until a Docker daemon is reachable",
		);
	}
});

logger.info("Sandbox service starting", { port });

const server = serve({
	port,
	fetch: app.fetch,
});

function gracefulShutdown(signal: string) {
	logger.info(`${signal} received, starting graceful shutdown`);
	server.close();
	logger.info("Graceful shutdown complete");
	process.exit(0);
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
