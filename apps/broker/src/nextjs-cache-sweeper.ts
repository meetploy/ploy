// Reconciles the Next.js ISR cache's accounting. Counters only ever drift
// upwards (an entry evicted or expired before a write purged it), so the
// sweep drops members whose key is gone, recomputes a missing project
// counter, forgets empty projects and recomputes the global counter, which is
// also what lets writes resume after the global counter went missing.

import { setNextjsCacheUsage } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";

import {
	GLOBAL_BYTES_KEY,
	PROJECTS_KEY,
	RECOMPUTE_GLOBAL_SCRIPT,
	SWEEP_PROJECT_SCRIPT,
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
	"eval" | "evalsha" | "smembers" | "get" | "zcard"
>;

export interface SweepResult {
	bytes: number;
	projects: number;
}

/**
 * One full sweep. `previous` holds each project's last logged usage; a
 * `nextjs_cache_usage` line is logged only for projects whose usage changed.
 */
export async function sweepNextjsCache(
	redis: NextjsCacheSweepRedis,
	limits: NextjsCacheLimits,
	previous: Map<string, ProjectUsage>,
): Promise<SweepResult> {
	const projects = await redis.smembers(PROJECTS_KEY);
	const seen = new Set<string>();
	for (const projectId of projects) {
		if (!PROJECT_ID_PATTERN.test(projectId)) {
			continue;
		}
		seen.add(projectId);
		const keys = projectAccountingKeys(projectId);
		let cursor = "0";
		for (let step = 0; step < MAX_SCAN_STEPS; step++) {
			const [next] = (await runNextjsCacheScript(
				redis,
				SWEEP_PROJECT_SCRIPT,
				6,
				keys.sizes,
				keys.entryIndex,
				keys.tagIndex,
				keys.bytes,
				GLOBAL_BYTES_KEY,
				PROJECTS_KEY,
				projectId,
				cursor,
				SCAN_COUNT,
				SCAN_COUNT,
			)) as [string, number];
			cursor = String(next);
			if (cursor === "0") {
				break;
			}
		}
		const usage: ProjectUsage = {
			bytes: Number(await redis.get(keys.bytes)) || 0,
			entries: await redis.zcard(keys.entryIndex),
			tags: await redis.zcard(keys.tagIndex),
		};
		logUsageIfChanged(projectId, usage, previous, limits);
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
): () => Promise<void> {
	const previous = new Map<string, ProjectUsage>();
	let running: Promise<void> | undefined;
	let stopped = false;

	const run = () => {
		// A lazy client that no ISR request has connected yet has nothing to
		// sweep; its first `ready` starts the sweeps.
		if (running || stopped || redis.status === "wait") {
			return;
		}
		running = sweepNextjsCache(redis, limits, previous)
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
