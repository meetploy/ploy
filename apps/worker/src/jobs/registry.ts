import { processEmailDeliveryNotifications } from "@meetploy/email";
import { logger } from "@meetploy/logger";

import { processAnalyticsAggregationJob } from "./analytics-aggregator.js";
import { processBillingJob } from "./billing.js";
import {
	processDiagnosticAggregation,
	processDiagnosticRetention,
} from "./diagnostic-aggregation.js";
import { processDnsDelegationJob, processDnsSyncJob } from "./dns-sync.js";
import { processEmailDomainsJob } from "./email-domains.js";
import { processEmailInboundJob } from "./email-inbound.js";
import { processInsightsAggregationJob } from "./insights-aggregator.js";
import { processLogRetentionJob } from "./log-retention.js";
import { processProductAnalyticsRevenueJob } from "./product-analytics-revenue.js";

import type { WorkerJob } from "./types.js";

export const JOBS: WorkerJob[] = [
	{
		name: "product-analytics-revenue",
		lockKey: "worker:product-analytics-revenue:lock",
		intervalMs: 15000,
		execute: processProductAnalyticsRevenueJob,
	},
	{
		name: "diagnostic-aggregation",
		lockKey: "worker:diagnostic-aggregation:lock",
		intervalMs: 60000,
		execute: processDiagnosticAggregation,
	},
	{
		name: "diagnostic-retention",
		lockKey: "worker:diagnostic-retention:lock",
		intervalMs: 3600000,
		execute: processDiagnosticRetention,
	},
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
		name: "email-domains",
		lockKey: "worker:email-domains:lock",
		intervalMs: 5 * 60 * 1000,
		execute: processEmailDomainsJob,
	},
	{
		name: "email-delivery-notifications",
		lockKey: "worker:email-delivery-notifications:lock",
		intervalMs: 1000,
		execute: processEmailDeliveryNotifications,
	},
	{
		name: "email-inbound",
		lockKey: "worker:email-inbound:lock",
		intervalMs: 5000,
		execute: processEmailInboundJob,
	},
	{
		name: "log-retention",
		lockKey: "worker:log-retention:lock",
		intervalMs: 60 * 60 * 1000, // hourly
		execute: processLogRetentionJob,
	},
	{
		name: "dns-sync",
		lockKey: "worker:dns-sync:lock",
		intervalMs: 30000,
		execute: processDnsSyncJob,
	},
	{
		name: "dns-delegation",
		lockKey: "worker:dns-delegation:lock",
		intervalMs: 5 * 60 * 1000,
		execute: processDnsDelegationJob,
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
