import { logger } from "@meetploy/logger";

import { processBillingJob } from "./billing.js";
import { processMonthlyBillingJob } from "./monthly-billing.js";

import type { WorkerJob } from "./types.js";

export const JOBS: WorkerJob[] = [
	{
		name: "billing",
		lockKey: "worker:billing:lock",
		intervalMs: 5000,
		execute: processBillingJob,
	},
	{
		name: "monthly-billing",
		lockKey: "worker:monthly-billing:lock",
		intervalMs: 3600000, // 1 hour - job internally checks if it's the 1st of the month
		execute: processMonthlyBillingJob,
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
