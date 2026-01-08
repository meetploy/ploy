import { Decimal } from "decimal.js";

import {
	getProOrganizationsWithStripe,
	processOrganizationMonthlyBilling,
} from "@/services/monthly-billing-processor.js";

import { logger } from "@meetploy/logger";

import type { MonthlyBillingStats } from "./types.js";

export async function processMonthlyBillingJob(): Promise<void> {
	const now = new Date();

	// Only run on the 1st of the month (UTC)
	if (now.getUTCDate() !== 1) {
		return;
	}

	// Calculate billing period (previous month)
	const billingPeriodEnd = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
	);
	const billingPeriodStart = new Date(
		Date.UTC(
			billingPeriodEnd.getUTCFullYear(),
			billingPeriodEnd.getUTCMonth() - 1,
			1,
		),
	);

	logger.info("Starting monthly billing job", {
		billingPeriodStart: billingPeriodStart.toISOString(),
		billingPeriodEnd: billingPeriodEnd.toISOString(),
	});

	const stats: MonthlyBillingStats = {
		organizationsProcessed: 0,
		invoicesCreated: 0,
		totalStorageBytes: 0,
		totalStorageAmount: "0",
		totalRequestLogsCount: 0,
		totalRequestLogsAmount: "0",
		totalLiveLogsCount: 0,
		totalLiveLogsAmount: "0",
		totalD1RowsRead: 0,
		totalD1RowsWritten: 0,
		totalD1Amount: "0",
		totalAmount: "0",
		errors: 0,
	};

	try {
		const proOrganizations = await getProOrganizationsWithStripe();

		logger.info("Found Pro organizations for billing", {
			count: proOrganizations.length,
		});

		for (const org of proOrganizations) {
			logger.info("Processing monthly billing for organization", {
				organizationId: org.id,
				organizationName: org.name,
			});

			const result = await processOrganizationMonthlyBilling(
				org.id,
				org.stripeCustomerId,
				billingPeriodStart,
				billingPeriodEnd,
			);

			stats.organizationsProcessed += 1;

			if (result.success) {
				if (result.invoiceId) {
					stats.invoicesCreated += 1;
				}
				stats.totalStorageBytes += result.storageBytes;
				stats.totalStorageAmount = new Decimal(stats.totalStorageAmount)
					.plus(result.storageAmount)
					.toString();
				stats.totalRequestLogsCount += result.requestLogsCount;
				stats.totalRequestLogsAmount = new Decimal(stats.totalRequestLogsAmount)
					.plus(result.requestLogsAmount)
					.toString();
				stats.totalLiveLogsCount += result.liveLogsCount;
				stats.totalLiveLogsAmount = new Decimal(stats.totalLiveLogsAmount)
					.plus(result.liveLogsAmount)
					.toString();
				stats.totalD1RowsRead += result.d1RowsRead;
				stats.totalD1RowsWritten += result.d1RowsWritten;
				stats.totalD1Amount = new Decimal(stats.totalD1Amount)
					.plus(result.d1Amount)
					.toString();
				stats.totalAmount = new Decimal(stats.totalAmount)
					.plus(result.totalAmount)
					.toString();

				logger.info("Processed monthly billing for organization", {
					organizationId: org.id,
					invoiceId: result.invoiceId,
					totalAmount: result.totalAmount,
				});
			} else {
				stats.errors += 1;
				logger.error("Failed to process monthly billing for organization", {
					organizationId: org.id,
					error: result.error,
				});
			}
		}

		logger.info("Monthly billing job completed", stats);
	} catch (error) {
		logger.error(
			"Monthly billing job failed",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}
