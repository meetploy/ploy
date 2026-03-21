import { logger } from "@meetploy/logger";

import type { WorkerJob } from "./types.js";

async function runIdleMaintenanceJob(): Promise<void> {
	logger.debug("Worker bulk-data jobs disabled after ClickHouse cutover");
}

export const JOBS: WorkerJob[] = [
	{
		name: "idle-maintenance",
		lockKey: "worker:idle-maintenance:lock",
		intervalMs: 60000,
		execute: runIdleMaintenanceJob,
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
