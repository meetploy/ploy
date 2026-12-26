import { runEdgeDnsCheck } from "@/edge-tls/dns-check.js";
import { runEdgeSweep } from "@/edge-tls/sweep.js";
import { runEdgeCertificateSync } from "@/edge-tls/sync.js";

import { syncBrandedNameservers } from "@meetploy/dns";
import {
	deleteExpiredDmarcReports,
	processDmarcReportEmails,
	processEmailDeliveryNotifications,
} from "@meetploy/email";
import { logger } from "@meetploy/logger";
import { processAuthHookDeliveries } from "@meetploy/tools";

import { processAnalyticsAggregationJob } from "./analytics-aggregator.js";
import { processBillingJob } from "./billing.js";
import {
	processDiagnosticAggregation,
	processDiagnosticRetention,
} from "./diagnostic-aggregation.js";
import { processDnsDelegationJob, processDnsSyncJob } from "./dns-sync.js";
import { processEmailDomainsJob } from "./email-domains.js";
import { processEmailInboundJob } from "./email-inbound.js";
import { processErrorAlertsJob } from "./error-alerts.js";
import { processInsightsAggregationJob } from "./insights-aggregator.js";
import { processLogRetentionJob } from "./log-retention.js";
import { processRequestLogsCleanupJob } from "./request-logs-cleanup.js";

import type { WorkerJob } from "./types.js";

export const JOBS: WorkerJob[] = [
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
		name: "auth-hooks",
		lockKey: "worker:auth-hooks:lock",
		intervalMs: 5000,
		execute: processAuthHookDeliveries,
	},
	{
		name: "email-inbound",
		lockKey: "worker:email-inbound:lock",
		intervalMs: 5000,
		execute: processEmailInboundJob,
	},
	{
		name: "email-dmarc-reports",
		lockKey: "worker:email-dmarc-reports:lock",
		intervalMs: 30_000,
		execute: processDmarcReportEmails,
	},
	{
		name: "email-dmarc-retention",
		lockKey: "worker:email-dmarc-retention:lock",
		intervalMs: 60 * 60 * 1000,
		execute: async () => {
			const deleted = await deleteExpiredDmarcReports();
			if (deleted.reports > 0 || deleted.messages > 0) {
				logger.info("Deleted expired DMARC reports", deleted);
			}
		},
	},
	{
		name: "error-alerts",
		lockKey: "worker:error-alerts:lock",
		intervalMs: 60_000,
		execute: async () => {
			await processErrorAlertsJob();
		},
	},
	{
		name: "log-retention",
		lockKey: "worker:log-retention:lock",
		intervalMs: 60 * 60 * 1000, // hourly
		execute: processLogRetentionJob,
	},
	{
		name: "request-logs-cleanup",
		lockKey: "worker:request-logs-cleanup:lock",
		intervalMs: 5000,
		execute: processRequestLogsCleanupJob,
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
	{
		name: "dns-nameservers",
		lockKey: "worker:dns-nameservers:lock",
		intervalMs: 15 * 60 * 1000,
		execute: syncBrandedNameservers,
	},
];

/**
 * Jobs of the edge TLS worker (`WORKER_MODE=edge-tls`). It runs as its own
 * Deployment because it reads certificate private keys and writes to
 * Certificate Manager, which the general worker must not be able to do.
 */
export const EDGE_TLS_JOBS: WorkerJob[] = [
	{
		name: "edge-tls-issuance",
		lockKey: "worker:edge-tls-issuance:lock",
		intervalMs: 30_000,
		execute: async () => {
			await runEdgeDnsCheck();
			await runEdgeSweep();
		},
	},
	{
		name: "edge-tls-sync",
		lockKey: "worker:edge-tls-sync:lock",
		intervalMs: 60_000,
		execute: async () => {
			await runEdgeCertificateSync();
		},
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
