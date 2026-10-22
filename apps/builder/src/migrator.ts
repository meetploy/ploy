import { randomUUID } from "node:crypto";
import { hostname } from "node:os";

import { closeRedisClient } from "@meetploy/cache";
import {
	BuildLogLevel,
	closeDatabase,
	setQueryTags,
	validateEncryptionKey,
} from "@meetploy/db";
import {
	initializeInstrumentation,
	runBackgroundTask,
	shutdownInstrumentation,
} from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import { startPollingLoop } from "@meetploy/tools";

import {
	appendDeploymentMigrationLog,
	claimDeploymentMigration,
	completeDeploymentMigration,
	renewDeploymentMigration,
	type DeploymentMigrationRow,
} from "./services/migration-runs.js";
import { processDeploymentMigration } from "./services/migrator.js";
import { addLogEntry, setBuildLogSink } from "./utils/add-log-entry.js";

// ploy-migrator: applies customer database changes for deployments in its own
// process and pod, away from untrusted build execution. It only needs the
// control-plane database, read-only repository access, and the DB service.

function positiveInt(name: string, fallback: number): number {
	const value = Number(process.env[name] || fallback);
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new Error(`Invalid ${name}`);
	}
	return value;
}

const dbServiceUrl = process.env.DB_URL;
if (!dbServiceUrl) {
	throw new Error("DB_URL is required for the migrator");
}
const concurrency = positiveInt("MIGRATOR_CONCURRENCY", 4);
const leaseMs = positiveInt("MIGRATOR_LEASE_MS", 60_000);
const maxAttempts = positiveInt("MIGRATOR_MAX_ATTEMPTS", 3);
const workDir = process.env.MIGRATOR_WORK_DIR || undefined;
const processId = `${hostname()}:${String(process.pid)}`;

validateEncryptionKey();
setQueryTags({
	application: "migrator",
	framework: "drizzle",
	db_driver: "pg",
});
// Log lines go to the run, not the build log stream: the waiting builder relays
// them, so only the builder mints build_log ids and their order is causal. Writes
// are chained per deployment to keep order and flushed before the run completes.
const logWrites = new Map<string, Promise<void>>();
setBuildLogSink((deploymentId, level, message, command) => {
	const previous = logWrites.get(deploymentId) ?? Promise.resolve();
	logWrites.set(
		deploymentId,
		previous
			.then(() =>
				appendDeploymentMigrationLog(deploymentId, { level, message, command }),
			)
			.catch((error: unknown) => {
				logger.warn("Failed to record migration log line", {
					deploymentId,
					error: error instanceof Error ? error.message : String(error),
				});
			}),
	);
});
const sdk = initializeInstrumentation({
	serviceName: process.env.OTEL_SERVICE_NAME ?? "ploy-migrator",
	projectId: process.env.GOOGLE_CLOUD_PROJECT,
});

const inFlight = new Set<Promise<void>>();

async function runClaimed(
	run: DeploymentMigrationRow,
	owner: string,
): Promise<void> {
	const renewal = setInterval(
		() => {
			void renewDeploymentMigration(run.id, owner, leaseMs).catch(
				(error: unknown) => {
					logger.warn("Failed to renew migration lease", {
						runId: run.id,
						error: error instanceof Error ? error.message : String(error),
					});
				},
			);
		},
		Math.max(1000, Math.floor(leaseMs / 4)),
	);
	let error: string | null = null;
	try {
		if (run.attempts > maxAttempts) {
			throw new Error(
				`Gave up after ${String(maxAttempts)} interrupted attempts`,
			);
		}
		await runBackgroundTask(
			{ serviceName: "ploy-migrator", action: "deployment-migration" },
			() =>
				processDeploymentMigration(run, {
					dbServiceUrl: dbServiceUrl!,
					workDir,
				}),
		);
	} catch (cause) {
		error = cause instanceof Error ? cause.message : String(cause);
		logger.error("Deployment migration failed", {
			runId: run.id,
			deploymentId: run.deploymentId,
			attempts: run.attempts,
			error,
		});
		addLogEntry(
			run.deploymentId,
			BuildLogLevel.ERROR,
			`Database migrations failed: ${error}`,
		);
	} finally {
		clearInterval(renewal);
	}
	const logged = logWrites.get(run.deploymentId);
	await logged;
	if (logWrites.get(run.deploymentId) === logged) {
		logWrites.delete(run.deploymentId);
	}
	if (!(await completeDeploymentMigration(run.id, owner, { error }))) {
		logger.warn("Migration run was taken over before completion", {
			runId: run.id,
			deploymentId: run.deploymentId,
		});
	}
}

async function poll(): Promise<void> {
	while (inFlight.size < concurrency) {
		const owner = `${processId}:${randomUUID()}`;
		const run = await claimDeploymentMigration(owner, leaseMs);
		if (!run) {
			return;
		}
		logger.info("Claimed deployment migration", {
			runId: run.id,
			deploymentId: run.deploymentId,
			applyMigrations: run.applyMigrations,
			attempts: run.attempts,
		});
		const task = runClaimed(run, owner).catch((error: unknown) => {
			logger.error(
				"Failed to record deployment migration outcome",
				error instanceof Error ? error : new Error(String(error)),
			);
		});
		inFlight.add(task);
		void task.finally(() => inFlight.delete(task));
	}
}

const loop = startPollingLoop({
	name: "deployment-migrations",
	intervalMs: 1000,
	poll,
	runImmediately: true,
	context: { service: "ploy-migrator" },
});

let shuttingDown = false;
async function shutdown(): Promise<void> {
	if (shuttingDown) {
		return;
	}
	shuttingDown = true;
	logger.info("Stopping migrator", { inFlight: inFlight.size });
	await loop.stop();
	// Let running migrations finish; an unfinished lease is reclaimed later.
	const deadline = Number(process.env.MIGRATOR_SHUTDOWN_GRACE_MS || 50_000);
	await Promise.race([
		Promise.allSettled([...inFlight]),
		new Promise((resolve) => setTimeout(resolve, deadline)),
	]);
	await Promise.allSettled([closeDatabase(), closeRedisClient()]);
	await shutdownInstrumentation(sdk);
	process.exit(0);
}

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
process.on("unhandledRejection", (reason) => {
	logger.error(
		"Unhandled promise rejection",
		reason instanceof Error ? reason : new Error(String(reason)),
	);
});

logger.info("Migrator started", { concurrency, leaseMs });
