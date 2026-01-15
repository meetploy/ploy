import { Decimal } from "decimal.js";

import {
	processDBUsageBilling,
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
		dbUsageLogsProcessed: 0,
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

	// Process DB usage billing
	let hasMoreDBUsage = true;

	while (hasMoreDBUsage) {
		const orgWithDBUsage = await findOrganizationWithUnprocessedDBUsage();

		if (!orgWithDBUsage) {
			hasMoreDBUsage = false;
			break;
		}

		try {
			const dbStats = await processDBUsageBilling(
				orgWithDBUsage.organizationId,
				BATCH_SIZE,
			);

			stats.dbUsageLogsProcessed += dbStats.dbUsageLogsProcessed;
			stats.totalCreditsDeducted = new Decimal(stats.totalCreditsDeducted)
				.plus(dbStats.creditsDeducted)
				.toString();

			if (dbStats.organizationUpdated) {
				stats.organizationsUpdated += 1;
			}

			logger.info("Processed DB usage billing for organization", {
				organizationId: orgWithDBUsage.organizationId,
				...dbStats,
			});
		} catch (error) {
			logger.error(
				`Failed to process DB usage billing for organization ${orgWithDBUsage.organizationId}`,
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}

	if (
		stats.projectsProcessed > 0 ||
		stats.internalUsageLogsProcessed > 0 ||
		stats.dbUsageLogsProcessed > 0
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

async function findOrganizationWithUnprocessedDBUsage(): Promise<{
	organizationId: string;
} | null> {
	const result = await db.query.dbUsageLog.findFirst({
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
