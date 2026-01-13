import { logger } from "@meetploy/logger";

import { collectSnapshotsJob } from "./collect-snapshots.js";
import { healthCheckJob } from "./health-check.js";
import { processRestoresJob } from "./process-restores.js";
import { syncProOrgsJob } from "./sync-pro-orgs.js";

import type { WorkerJob } from "./types.js";

export const JOBS: WorkerJob[] = [
	{
		name: "sync-pro-orgs",
		lockKey: "litestream:sync-pro-orgs:lock",
		intervalMs: 30000,
		execute: syncProOrgsJob,
	},
	{
		name: "health-check",
		lockKey: "litestream:health-check:lock",
		intervalMs: 15000,
		execute: healthCheckJob,
	},
	{
		name: "collect-snapshots",
		lockKey: "litestream:collect-snapshots:lock",
		intervalMs: 300000,
		execute: collectSnapshotsJob,
	},
	{
		name: "process-restores",
		lockKey: "litestream:process-restores:lock",
		intervalMs: 5000,
		execute: processRestoresJob,
	},
];

export async function executeJob(job: WorkerJob): Promise<void> {
	try {
		await job.execute();
	} catch (error) {
		logger.error(
			`Job ${job.name} failed`,
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}
