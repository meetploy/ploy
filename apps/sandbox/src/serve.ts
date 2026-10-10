import { serve } from "@hono/node-server";
import { Hono } from "hono";

import { db, SandboxStatus } from "@meetploy/db";
import {
	createDiagnosticMiddleware,
	setDiagnosticOrganization,
} from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import {
	createSandboxRoutes,
	dockerAvailable,
	startSandboxIdleSweeper,
} from "@meetploy/sandbox-core";

import { BoatRuntime } from "./boat-runtime.js";
import { manager, provider, refreshAiTokens, runtime } from "./manager.js";
import { ensureEgressProxy, isolationEnabled } from "./network.js";
import { sweepRetention, sweepAbandonedBuilds } from "./retention.js";
import { authorizeSandboxScope } from "./scope.js";

const app = new Hono();
app.use("*", createDiagnosticMiddleware("sandbox"));

// Health check
app.get("/", (c) => c.text("Sandbox Service OK"));

// Sandbox API (mirrors a subset of the Cloudflare Sandbox SDK)
app.route(
	"/v1/sandboxes",
	createSandboxRoutes(manager, {
		authorizeScope: authorizeSandboxScope,
		onAuthorizedScope: (context, scope) =>
			setDiagnosticOrganization(context, scope.organizationId),
		logger,
	}),
);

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

if (runtime instanceof BoatRuntime) {
	try {
		await runtime.checkConfiguration(process.env.SANDBOX_AI_URL);
	} catch (error) {
		logger.error("Sandbox service misconfigured for the boat provider", {
			error: error instanceof Error ? error.message : String(error),
		});
		process.exit(1);
	}
}

// Sandboxes created by the Docker provider can't be managed by Boat: their
// container and volume (with the customer's files) stay on the old Docker host.
if (runtime instanceof BoatRuntime) {
	const leftovers = (
		await db.query.sandbox.findMany({
			where: {
				status: { ne: SandboxStatus.DESTROYED },
				containerId: { isNotNull: true },
			},
			columns: { containerId: true },
		})
	).filter((row) => !row.containerId?.startsWith("bx_"));
	if (leftovers.length > 0) {
		logger.warn(
			"Sandboxes from a previous Docker provider still exist; destroy them on the old Docker host (they are re-created on Boat on next use, but their containers and volumes are not removed)",
			{ count: leftovers.length },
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

/** Run a background task every `intervalMs`, never overlapping itself. */
function every(name: string, intervalMs: number, task: () => Promise<number>) {
	let running = false;
	const timer = setInterval(() => {
		if (running) {
			return;
		}
		running = true;
		task()
			.then((count) => {
				if (count > 0) {
					logger.info(`Sandbox ${name}`, { count });
				}
			})
			.catch((error: unknown) => {
				logger.error(`Sandbox ${name} failed`, {
					error: error instanceof Error ? error.message : String(error),
				});
			})
			.finally(() => {
				running = false;
			});
	}, intervalMs);
	timer.unref();
	return () => clearInterval(timer);
}

const stopTasks =
	sweepIntervalS > 0
		? [
				every("AI token refresh", 5 * 60_000, refreshAiTokens),
				every("abandoned builds", 60_000, sweepAbandonedBuilds),
				every("retention sweep", 60 * 60_000, () => sweepRetention()),
			]
		: [];

const server = serve({
	port,
	// HOST lets tests bind to loopback only; default is all interfaces.
	hostname: process.env.HOST || undefined,
	fetch: app.fetch,
});

function gracefulShutdown(signal: string) {
	logger.info(`${signal} received, starting graceful shutdown`);
	stopIdleSweeper?.();
	for (const stop of stopTasks) {
		stop();
	}
	server.close();
	logger.info("Graceful shutdown complete");
	process.exit(0);
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
