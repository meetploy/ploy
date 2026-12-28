// Reconciles the Next.js ISR cache's accounting and retires dead data.
// Counters only ever drift upwards (an entry evicted or expired before a
// write purged it), so the sweep drops members whose key is gone, recomputes
// a missing project counter, forgets empty projects and recomputes the global
// counter, which is also what lets writes resume after the global counter
// went missing. It also deletes every key of projects that are deleted or
// soft-deleted in Postgres, and drops the entries of deployments that a newer
// deployment of the same project superseded once they sat idle for
// `deploymentIdleMs`. Every step is a bounded Lua batch.

import { setNextjsCacheUsage } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";

import {
	GLOBAL_BYTES_KEY,
	PROJECTS_KEY,
	PURGE_PROJECT_SCRIPT,
	RECOMPUTE_GLOBAL_SCRIPT,
	ROLLOVER_SCRIPT,
	SWEEP_PROJECT_SCRIPT,
	deploymentIndexKey,
	projectAccountingKeys,
	type NextjsCacheLimits,
	runNextjsCacheScript,
	type NextjsCacheScriptRedis,
} from "./routes/nextjs-cache-scripts.js";

import type { Redis } from "ioredis";

const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SCAN_COUNT = 500;
const MAX_SCAN_STEPS = 10_000;

export interface ProjectUsage {
	bytes: number;
	entries: number;
	tags: number;
}

export type NextjsCacheSweepRedis = Pick<
	Redis,
	"eval" | "evalsha" | "smembers" | "get" | "zcard" | "zrange"
>;

/**
 * Returns the subset of the given project ids that are active (project and
 * organization not deleted). A throw skips deletions for this sweep.
 */
export type ActiveProjectsCheck = (
	projectIds: string[],
) => Promise<Set<string>>;

export interface SweepResult {
	bytes: number;
	projects: number;
}

async function activeSubset(
	projectIds: string[],
	check: ActiveProjectsCheck | undefined,
): Promise<Set<string> | undefined> {
	if (!check || projectIds.length === 0) {
		return undefined;
	}
	try {
		return await check(projectIds);
	} catch (error) {
		logger.warn("Next.js cache sweep could not check projects", {
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

async function runSteps(
	step: () => Promise<boolean>,
	maxSteps = MAX_SCAN_STEPS,
): Promise<void> {
	for (let index = 0; index < maxSteps; index++) {
		if (!(await step())) {
			return;
		}
	}
}

/** Deletes every key of a project, in bounded batches. */
export async function purgeNextjsCacheProject(
	redis: NextjsCacheScriptRedis,
	projectId: string,
): Promise<number> {
	let total = 0;
	await runSteps(async () => {
		const [removed, done] = (await runNextjsCacheScript(
			redis,
			PURGE_PROJECT_SCRIPT,
			2,
			GLOBAL_BYTES_KEY,
			PROJECTS_KEY,
			projectId,
			SCAN_COUNT,
		)) as [number, number];
		total += Number(removed) || 0;
		return Number(done) !== 1;
	});
	return total;
}

async function sweepProject(
	redis: NextjsCacheSweepRedis,
	limits: NextjsCacheLimits,
	projectId: string,
): Promise<void> {
	let cursor = "0";
	await runSteps(async () => {
		const [next] = (await runNextjsCacheScript(
			redis,
			SWEEP_PROJECT_SCRIPT,
			2,
			GLOBAL_BYTES_KEY,
			PROJECTS_KEY,
			projectId,
			cursor,
			SCAN_COUNT,
			SCAN_COUNT,
		)) as [string, number];
		cursor = String(next);
		return cursor !== "0";
	});
	await runSteps(async () => {
		const removed = await runNextjsCacheScript(
			redis,
			ROLLOVER_SCRIPT,
			2,
			GLOBAL_BYTES_KEY,
			PROJECTS_KEY,
			projectId,
			limits.deploymentIdleMs,
			SCAN_COUNT,
		);
		return Number(removed) >= SCAN_COUNT;
	});
}

async function projectUsage(
	redis: NextjsCacheSweepRedis,
	projectId: string,
): Promise<ProjectUsage> {
	const keys = projectAccountingKeys(projectId);
	let entries = 0;
	for (const deploymentId of await redis.zrange(keys.deployments, 0, -1)) {
		entries += await redis.zcard(deploymentIndexKey(projectId, deploymentId));
	}
	return {
		bytes: Number(await redis.get(keys.bytes)) || 0,
		entries,
		tags: await redis.zcard(keys.tagIndex),
	};
}

/**
 * One full sweep. `previous` holds each project's last logged usage; a
 * `nextjs_cache_usage` line is logged only for projects whose usage changed.
 */
export async function sweepNextjsCache(
	redis: NextjsCacheSweepRedis,
	limits: NextjsCacheLimits,
	previous: Map<string, ProjectUsage>,
	activeProjects?: ActiveProjectsCheck,
): Promise<SweepResult> {
	const projects = (await redis.smembers(PROJECTS_KEY)).filter((projectId) =>
		PROJECT_ID_PATTERN.test(projectId),
	);
	const active = await activeSubset(projects, activeProjects);
	const seen = new Set<string>();
	for (const projectId of projects) {
		if (active && !active.has(projectId)) {
			const removed = await purgeNextjsCacheProject(redis, projectId);
			logger.info("nextjs_cache_project_purged", {
				event: "nextjs_cache_project_purged",
				projectId,
				removed,
			});
			continue;
		}
		seen.add(projectId);
		await sweepProject(redis, limits, projectId);
		logUsageIfChanged(
			projectId,
			await projectUsage(redis, projectId),
			previous,
			limits,
		);
	}
	for (const projectId of previous.keys()) {
		if (!seen.has(projectId)) {
			logUsageIfChanged(
				projectId,
				{ bytes: 0, entries: 0, tags: 0 },
				previous,
				limits,
			);
			previous.delete(projectId);
		}
	}
	return await recomputeNextjsCacheGlobal(redis);
}

function logUsageIfChanged(
	projectId: string,
	usage: ProjectUsage,
	previous: Map<string, ProjectUsage>,
	limits: NextjsCacheLimits,
): void {
	const last = previous.get(projectId);
	if (
		last &&
		last.bytes === usage.bytes &&
		last.entries === usage.entries &&
		last.tags === usage.tags
	) {
		return;
	}
	previous.set(projectId, usage);
	logger.info("nextjs_cache_usage", {
		event: "nextjs_cache_usage",
		projectId,
		bytes: usage.bytes,
		entries: usage.entries,
		tags: usage.tags,
		quotaBytes: limits.projectQuotaBytes,
	});
}

/**
 * Sweeps once the client is ready (and again whenever it reconnects) and then
 * every `sweepIntervalMs`; it never connects the client itself. Runs never
 * overlap, and a failed sweep is logged and retried on the next tick. Returns
 * a cleanup that waits for a running sweep.
 */
export function startNextjsCacheSweeper(
	redis: Redis,
	limits: NextjsCacheLimits,
	activeProjects?: ActiveProjectsCheck,
	/** While true (the off switch), ticks are skipped. */
	paused?: () => boolean,
): () => Promise<void> {
	const previous = new Map<string, ProjectUsage>();
	let running: Promise<void> | undefined;
	let stopped = false;

	const run = () => {
		// A lazy client that no ISR request has connected yet has nothing to
		// sweep; its first `ready` starts the sweeps.
		if (running || stopped || redis.status === "wait" || paused?.()) {
			return;
		}
		running = sweepNextjsCache(redis, limits, previous, activeProjects)
			.then(() => undefined)
			.catch((error: unknown) => {
				logger.warn("Next.js cache sweep failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			})
			.finally(() => {
				running = undefined;
			});
	};

	redis.on("ready", run);
	const interval = setInterval(run, limits.sweepIntervalMs);
	interval.unref();
	if (redis.status === "ready") {
		run();
	}

	return async () => {
		stopped = true;
		clearInterval(interval);
		redis.off("ready", run);
		await running;
	};
}

/**
 * Recomputes the global counter from the project counters and publishes the
 * aggregate metric. Also run once when the client first connects, so a fresh
 * or flushed database admits writes without waiting for the first sweep.
 */
export async function recomputeNextjsCacheGlobal(
	redis: NextjsCacheScriptRedis,
): Promise<SweepResult> {
	const [bytes, count] = (await runNextjsCacheScript(
		redis,
		RECOMPUTE_GLOBAL_SCRIPT,
		2,
		GLOBAL_BYTES_KEY,
		PROJECTS_KEY,
	)) as [number, number];
	const result = { bytes: Number(bytes) || 0, projects: Number(count) || 0 };
	setNextjsCacheUsage(result.bytes, result.projects);
	return result;
}
