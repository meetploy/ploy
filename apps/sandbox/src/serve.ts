import { serve } from "@hono/node-server";
import { Hono } from "hono";

import { logger } from "@meetploy/logger";
import {
	createSandboxRoutes,
	dockerAvailable,
	startSandboxIdleSweeper,
} from "@meetploy/sandbox-core";

import { isPrivateUrl } from "./boat-runtime.js";
import { manager, provider } from "./manager.js";
import { ensureEgressProxy, isolationEnabled } from "./network.js";

const app = new Hono();

// Health check
app.get("/", (c) => c.text("Sandbox Service OK"));

// Sandbox API (mirrors a subset of the Cloudflare Sandbox SDK)
app.route("/v1/sandboxes", createSandboxRoutes(manager));

const port = Number(process.env.PORT) || 4006;

// Docker daemon check + egress-proxy pre-warm are Docker-runtime concerns. A
// hosted provider (e.g. boat) manages its own machines and isolation.
if (provider === "docker") {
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
		// Pre-warm the shared egress proxy so the first launch is fast and
		// misconfiguration surfaces at startup. Per-project networks are created on
		// demand at launch.
		try {
			await ensureEgressProxy();
			logger.info("Sandbox egress proxy ready");
		} catch (error) {
			logger.error("Failed to initialize sandbox network isolation", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	});
}

if (provider === "boat") {
	const aiUrl = process.env.SANDBOX_AI_URL;
	if (!aiUrl || isPrivateUrl(aiUrl)) {
		logger.warn(
			"SANDBOX_AI_URL must be a public URL for the boat provider; sandboxes of projects with `ai: true` cannot reach the AI gateway",
			{ aiUrl },
		);
	}
}

logger.info("Sandbox service starting", { port, provider });

// Suspend idle sandboxes in the background (production control plane only — the
// emulator deliberately omits this). Each sandbox sleeps after its own
// `sleepAfterS`; this only controls how often we scan. Set the interval to 0 to
// disable the sweeper entirely.
const sweepIntervalS = Number(process.env.SANDBOX_SWEEP_INTERVAL_S ?? 60);
const stopIdleSweeper =
	sweepIntervalS > 0
		? startSandboxIdleSweeper(manager, {
				intervalMs: sweepIntervalS * 1000,
				logger,
			})
		: undefined;
if (!stopIdleSweeper) {
	logger.warn("Sandbox idle sweeper disabled (SANDBOX_SWEEP_INTERVAL_S=0)");
}

const server = serve({
	port,
	fetch: app.fetch,
});

function gracefulShutdown(signal: string) {
	logger.info(`${signal} received, starting graceful shutdown`);
	stopIdleSweeper?.();
	server.close();
	logger.info("Graceful shutdown complete");
	process.exit(0);
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
