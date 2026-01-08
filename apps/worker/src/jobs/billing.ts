import { Decimal } from "decimal.js";

import { processInternalUsageBilling } from "@/services/billing-processor.js";

import { db } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { BillingStats } from "./types.js";

const BATCH_SIZE = 1000;

/**
 * Real-time billing job - processes only AI costs (internal usage).
 * Request logs, live logs, and D1 usage are now billed monthly via Stripe.
 */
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

	// Process ONLY internal usage billing (AI SQL generation, etc.) in real-time
	// Request logs, live logs, and D1 usage are now billed monthly via Stripe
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

	if (stats.internalUsageLogsProcessed > 0) {
		logger.info("Billing job cycle completed", stats);
	}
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
