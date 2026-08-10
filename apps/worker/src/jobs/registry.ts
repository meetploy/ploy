import { logger } from "@meetploy/logger";

import { processAnalyticsAggregationJob } from "./analytics-aggregator.js";
import { processBillingJob } from "./billing.js";
import { processInsightsAggregationJob } from "./insights-aggregator.js";
import { processLogRetentionJob } from "./log-retention.js";

import type { WorkerJob } from "./types.js";

export const JOBS: WorkerJob[] = [
	{
		name: "billing",
		lockKey: "worker:billing:lock",
		intervalMs: 5000,
		execute: processBillingJob,
	},
	{
		name: "insights-aggregation",
		lockKey: "worker:insights-aggregation:lock",
		intervalMs: 60000,
		execute: processInsightsAggregationJob,
	},
	{
		name: "analytics-aggregation",
		lockKey: "worker:analytics-aggregation:lock",
		intervalMs: 60000,
		execute: processAnalyticsAggregationJob,
	},
	{
		name: "log-retention",
		lockKey: "worker:log-retention:lock",
		intervalMs: 60 * 60 * 1000, // hourly
		execute: processLogRetentionJob,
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
