import { serve } from "@hono/node-server";
import { Hono } from "hono";

import { db, SandboxStatus } from "@meetploy/db";
import {
	createDiagnosticMiddleware,
	setDiagnosticOrganization,
	createPlatformMetricsMiddleware,
	startPlatformMetrics,
	stopPlatformMetrics,
} from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import {
	createSandboxRoutes,
	dockerAvailable,
	startSandboxIdleSweeper,
} from "@meetploy/sandbox-core";

import { settleDeletedProjectRecipes } from "./boat-recipe-retention.js";
import { createBoatRecipeRoutes } from "./boat-recipe-routes.js";
import { BoatRuntime, createBoatApi } from "./boat-runtime.js";
import { retryRefusedDeletions } from "./deletion-refusals.js";
import { trackInFlightRequests } from "./drain.js";
import { createPrivateExecutionInitialRoutes } from "./execution-initial-lifecycle-routes.js";
import { createPlatformExecutionRegistrationRoutes } from "./execution-registration.js";
import { createResourceOwnerControlRoutes } from "./execution-resource-owner-routes.js";
import {
	manager,
	provider,
	refreshAiTokens,
	runtime,
	privateProfiles,
	dbStore,
} from "./manager.js";
import { ensureEgressProxy, isolationEnabled } from "./network.js";
import { createPrivateProfileControlRoutes } from "./private-profile-routes.js";
import {
	reconcileProviderState,
	sweepAbandonedBuilds,
	sweepDeletedProjects,
	sweepRetention,
} from "./retention.js";
import { authorizeSandboxScope } from "./scope.js";

void startPlatformMetrics();

const app = new Hono()
	.use("*", createPlatformMetricsMiddleware())
	.route(
		"/v1/sandboxes/_private_profiles/private-profiles",
		createPrivateProfileControlRoutes(privateProfiles, {
			runtime,
			manager,
			store: dbStore,
		}),
	)
	.route("/v1/recipes", createBoatRecipeRoutes())
	.route(
		"/v1/sandboxes/_private_execution/registration",
		createPlatformExecutionRegistrationRoutes(),
	)
	.route(
		"/v1/sandboxes/_private_execution",
		createPrivateExecutionInitialRoutes(),
	)
	.route(
		"/v1/sandboxes/_private_execution/resource-owner",
		createResourceOwnerControlRoutes(),
	);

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
		// Of the recipe routes, which only the Boat provider has.
		guards: provider === "boat" ? ["expected-revision"] : [],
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
				every("deleted projects", 60_000, sweepDeletedProjects),
				every("deleted project recipes", 60_000, () =>
					settleDeletedProjectRecipes(
						runtime instanceof BoatRuntime ? createBoatApi() : null,
					),
				),
				every("provider reconcile", 5 * 60_000, () => reconcileProviderState()),
				every("refused deletions", 10 * 60_000, async () =>
					runtime instanceof BoatRuntime
						? await retryRefusedDeletions(runtime)
						: 0,
				),
			]
		: [];

const server = serve({
	port,
	// HOST lets tests bind to loopback only; default is all interfaces.
	hostname: process.env.HOST || undefined,
	fetch: app.fetch,
});

const inFlight = trackInFlightRequests(server);
// Keep below the pod's terminationGracePeriodSeconds so the drain ends before
// the kubelet's SIGKILL does.
const shutdownDrainMs =
	Number(process.env.SANDBOX_SHUTDOWN_DRAIN_S ?? 150) * 1000;
let shuttingDown = false;

/**
 * Stop background work, then keep serving until in-flight requests finish (a
 * build artifact still streaming to the builder would otherwise be cut off
 * mid-transfer) or the drain budget runs out.
 */
async function gracefulShutdown(signal: string) {
	if (shuttingDown) {
		return;
	}
	shuttingDown = true;
	logger.info(`${signal} received, starting graceful shutdown`);
	stopIdleSweeper?.();
	for (const stop of stopTasks) {
		stop();
	}
	if (inFlight.count > 0) {
		logger.info("Waiting for in-flight sandbox requests to finish", {
			count: inFlight.count,
			timeoutMs: shutdownDrainMs,
		});
		if (!(await inFlight.idle(shutdownDrainMs))) {
			logger.warn("Shutdown drain timed out; in-flight requests are cut off", {
				count: inFlight.count,
			});
		}
	}
	server.close();
	await stopPlatformMetrics();
	logger.info("Graceful shutdown complete");
	process.exit(0);
}

process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => void gracefulShutdown("SIGINT"));
