import { Decimal } from "decimal.js";

import {
	processCounterBillingBatch,
	processDBUsageBilling,
	processInternalUsageBilling,
	processLogBillingBatch,
	refreshUsageLimits,
} from "@/services/billing-processor.js";

import { db } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { BillingStats } from "./types.js";

const BATCH_SIZE = 1000;

/**
 * Ceiling on batches per run. The loops below used to be unbounded `for(;;)`
 * whose error path only logged, so a batch that made no progress would spin
 * forever while holding the job lock. A bounded run simply picks up where it
 * left off on the next tick.
 */
const MAX_BATCHES_PER_RUN = 20;

export async function processBillingJob(): Promise<void> {
	const stats: BillingStats = {
		requestLogsProcessed: 0,
		liveLogsProcessed: 0,
		internalUsageLogsProcessed: 0,
		dbUsageLogsProcessed: 0,
		totalCreditsDeducted: "0",
		organizationsUpdated: 0,
	};

	const addCredits = (amount: string): void => {
		stats.totalCreditsDeducted = new Decimal(stats.totalCreditsDeducted)
			.plus(amount)
			.toString();
	};

	try {
		const lifted = await refreshUsageLimits();
		if (lifted > 0) {
			logger.info("Lifted monthly usage limits", { organizations: lifted });
		}
	} catch (error) {
		logger.error(
			"Failed to refresh usage limits",
			error instanceof Error ? error : new Error(String(error)),
		);
	}

	// Request and live logs, billed as one global stream grouped by organization.

	for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
		try {
			const batchStats = await processLogBillingBatch(BATCH_SIZE);

			stats.requestLogsProcessed += batchStats.requestLogsProcessed;
			stats.liveLogsProcessed += batchStats.liveLogsProcessed;
			stats.organizationsUpdated += batchStats.organizationsUpdated;
			addCredits(batchStats.creditsDeducted);

			if (!batchStats.hasMore) {
				break;
			}
		} catch (error) {
			logger.error(
				"Failed to process log billing batch",
				error instanceof Error ? error : new Error(String(error)),
			);
			break;
		}
	}

	// Requests that were counted instead of logged.

	for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
		try {
			const { hasMore } = await processCounterBillingBatch(BATCH_SIZE);
			if (!hasMore) {
				break;
			}
		} catch (error) {
			logger.error(
				"Failed to process counter billing batch",
				error instanceof Error ? error : new Error(String(error)),
			);
			break;
		}
	}

	// Internal usage billing (AI SQL generation, etc.)

	for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
		const orgWithInternalUsage =
			await findOrganizationWithUnbilledInternalUsage();

		if (!orgWithInternalUsage) {
			break;
		}

		try {
			const internalStats = await processInternalUsageBilling(
				orgWithInternalUsage.organizationId,
				BATCH_SIZE,
			);

			// No progress means the batch cannot drain; stop rather than re-reading
			// the same rows for the rest of the run.
			if (internalStats.internalUsageLogsProcessed === 0) {
				break;
			}

			stats.internalUsageLogsProcessed +=
				internalStats.internalUsageLogsProcessed;
			addCredits(internalStats.creditsDeducted);

			if (internalStats.organizationUpdated) {
				stats.organizationsUpdated += 1;
			}
		} catch (error) {
			logger.error(
				`Failed to process internal usage billing for organization ${orgWithInternalUsage.organizationId}`,
				error instanceof Error ? error : new Error(String(error)),
			);
			break;
		}
	}

	// DB usage billing

	for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
		const orgWithDBUsage = await findOrganizationWithUnbilledDBUsage();

		if (!orgWithDBUsage) {
			break;
		}

		try {
			const dbStats = await processDBUsageBilling(
				orgWithDBUsage.organizationId,
				BATCH_SIZE,
			);

			if (dbStats.dbUsageLogsProcessed === 0) {
				break;
			}

			stats.dbUsageLogsProcessed += dbStats.dbUsageLogsProcessed;
			addCredits(dbStats.creditsDeducted);

			if (dbStats.organizationUpdated) {
				stats.organizationsUpdated += 1;
			}
		} catch (error) {
			logger.error(
				`Failed to process DB usage billing for organization ${orgWithDBUsage.organizationId}`,
				error instanceof Error ? error : new Error(String(error)),
			);
			break;
		}
	}

	if (
		stats.requestLogsProcessed > 0 ||
		stats.liveLogsProcessed > 0 ||
		stats.internalUsageLogsProcessed > 0 ||
		stats.dbUsageLogsProcessed > 0
	) {
		logger.info("Billing job cycle completed", stats);
	}
}

async function findOrganizationWithUnbilledInternalUsage(): Promise<{
	organizationId: string;
} | null> {
	const result = await db.query.internalUsageLog.findFirst({
		where: {
			billedAt: { isNull: true },
		},
		columns: { organizationId: true },
		orderBy: { createdAt: "asc" },
	});

	return result ? { organizationId: result.organizationId } : null;
}

async function findOrganizationWithUnbilledDBUsage(): Promise<{
	organizationId: string;
} | null> {
	const result = await db.query.dbUsageLog.findFirst({
		where: {
			billedAt: { isNull: true },
		},
		columns: { organizationId: true },
		orderBy: { createdAt: "asc" },
	});

	return result ? { organizationId: result.organizationId } : null;
}
