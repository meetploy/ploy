import { Decimal } from "decimal.js";

import {
	processD1UsageBilling,
	processInternalUsageBilling,
	processProjectBillingBatch,
} from "@/services/billing-processor.js";

import { db } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { BillingStats } from "./types.js";

const BATCH_SIZE = 1000;

export async function processBillingJob(): Promise<void> {
	const stats: BillingStats = {
		projectsProcessed: 0,
		requestLogsProcessed: 0,
		liveLogsProcessed: 0,
		internalUsageLogsProcessed: 0,
		d1UsageLogsProcessed: 0,
		totalCreditsDeducted: "0",
		organizationsUpdated: 0,
	};

	// Process project-based billing (request logs, live logs)
	let hasMoreProjects = true;

	while (hasMoreProjects) {
		const projectWithLogs = await findProjectWithUnprocessedLogs();

		if (!projectWithLogs) {
			hasMoreProjects = false;
			break;
		}

		try {
			const batchStats = await processProjectBillingBatch(
				projectWithLogs.projectId,
				projectWithLogs.organizationId,
				BATCH_SIZE,
			);

			stats.projectsProcessed += 1;
			stats.requestLogsProcessed += batchStats.requestLogsProcessed;
			stats.liveLogsProcessed += batchStats.liveLogsProcessed;
			stats.totalCreditsDeducted = new Decimal(stats.totalCreditsDeducted)
				.plus(batchStats.creditsDeducted)
				.toString();

			if (batchStats.organizationUpdated) {
				stats.organizationsUpdated += 1;
			}

			logger.info("Processed billing batch for project", {
				projectId: projectWithLogs.projectId,
				organizationId: projectWithLogs.organizationId,
				...batchStats,
			});
		} catch (error) {
			logger.error(
				`Failed to process billing for project ${projectWithLogs.projectId}`,
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}

	// Process internal usage billing (AI SQL generation, etc.)
	let hasMoreInternalUsage = true;

	while (hasMoreInternalUsage) {
		const orgWithInternalUsage =
			await findOrganizationWithUnprocessedInternalUsage();

		if (!orgWithInternalUsage) {
			hasMoreInternalUsage = false;
			break;
		}

		try {
			const internalStats = await processInternalUsageBilling(
				orgWithInternalUsage.organizationId,
				BATCH_SIZE,
			);

			stats.internalUsageLogsProcessed +=
				internalStats.internalUsageLogsProcessed;
			stats.totalCreditsDeducted = new Decimal(stats.totalCreditsDeducted)
				.plus(internalStats.creditsDeducted)
				.toString();

			if (internalStats.organizationUpdated) {
				stats.organizationsUpdated += 1;
			}

			logger.info("Processed internal usage billing for organization", {
				organizationId: orgWithInternalUsage.organizationId,
				...internalStats,
			});
		} catch (error) {
			logger.error(
				`Failed to process internal usage billing for organization ${orgWithInternalUsage.organizationId}`,
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}

	// Process D1 usage billing
	let hasMoreD1Usage = true;

	while (hasMoreD1Usage) {
		const orgWithD1Usage = await findOrganizationWithUnprocessedD1Usage();

		if (!orgWithD1Usage) {
			hasMoreD1Usage = false;
			break;
		}

		try {
			const d1Stats = await processD1UsageBilling(
				orgWithD1Usage.organizationId,
				BATCH_SIZE,
			);

			stats.d1UsageLogsProcessed += d1Stats.d1UsageLogsProcessed;
			stats.totalCreditsDeducted = new Decimal(stats.totalCreditsDeducted)
				.plus(d1Stats.creditsDeducted)
				.toString();

			if (d1Stats.organizationUpdated) {
				stats.organizationsUpdated += 1;
			}

			logger.info("Processed D1 usage billing for organization", {
				organizationId: orgWithD1Usage.organizationId,
				...d1Stats,
			});
		} catch (error) {
			logger.error(
				`Failed to process D1 usage billing for organization ${orgWithD1Usage.organizationId}`,
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}

	if (
		stats.projectsProcessed > 0 ||
		stats.internalUsageLogsProcessed > 0 ||
		stats.d1UsageLogsProcessed > 0
	) {
		logger.info("Billing job cycle completed", stats);
	}
}

async function findProjectWithUnprocessedLogs(): Promise<{
	projectId: string;
	organizationId: string;
} | null> {
	const result = await db.query.requestLog.findFirst({
		where: {
			processedAt: { isNull: true },
		},
		with: {
			deployment: {
				with: {
					project: true,
				},
			},
		},
	});

	if (result?.deployment?.project) {
		return {
			projectId: result.deployment.project.id,
			organizationId: result.deployment.project.organizationId,
		};
	}

	const liveLogResult = await db.query.liveLog.findFirst({
		where: {
			processedAt: { isNull: true },
		},
		with: {
			deployment: {
				with: {
					project: true,
				},
			},
		},
	});

	if (liveLogResult?.deployment?.project) {
		return {
			projectId: liveLogResult.deployment.project.id,
			organizationId: liveLogResult.deployment.project.organizationId,
		};
	}

	return null;
}

async function findOrganizationWithUnprocessedInternalUsage(): Promise<{
	organizationId: string;
} | null> {
	const result = await db.query.internalUsageLog.findFirst({
		where: {
			processedAt: { isNull: true },
		},
	});

	if (result) {
		return {
			organizationId: result.organizationId,
		};
	}

	return null;
}

async function findOrganizationWithUnprocessedD1Usage(): Promise<{
	organizationId: string;
} | null> {
	const result = await db.query.d1UsageLog.findFirst({
		where: {
			processedAt: { isNull: true },
		},
	});

	if (result) {
		return {
			organizationId: result.organizationId,
		};
	}

	return null;
}
