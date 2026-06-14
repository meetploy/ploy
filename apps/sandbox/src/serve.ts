import { serve } from "@hono/node-server";
import { Hono } from "hono";

import { logger } from "@meetploy/logger";
import { createSandboxRoutes, dockerAvailable } from "@meetploy/sandbox-core";

import { manager } from "./manager.js";
import { ensureSandboxNetwork, isolationEnabled } from "./network.js";

const app = new Hono();

// Health check
app.get("/", (c) => c.text("Sandbox Service OK"));

// Sandbox API (mirrors a subset of the Cloudflare Sandbox SDK)
app.route("/v1/sandboxes", createSandboxRoutes(manager));

const port = Number(process.env.PORT) || 4006;

void dockerAvailable().then(async (available) => {
	if (!available) {
		logger.warn(
			"Docker is not available — sandbox operations will fail until a Docker daemon is reachable",
		);
		return;
	}
	if (!isolationEnabled()) {
		logger.warn(
			"Sandbox network isolation is DISABLED (SANDBOX_NETWORK_ISOLATION=false) — sandboxes can reach local/private addresses",
		);
		return;
	}
	// Pre-warm the internal network + egress proxy so the first launch is fast
	// and misconfiguration surfaces at startup.
	try {
		const net = await ensureSandboxNetwork();
		logger.info("Sandbox network isolation ready", net);
	} catch (error) {
		logger.error("Failed to initialize sandbox network isolation", {
			error: error instanceof Error ? error.message : String(error),
		});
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
