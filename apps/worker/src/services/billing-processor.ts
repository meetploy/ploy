import { Decimal } from "decimal.js";

import {
	calculateDBCost,
	calculateLiveLogCost,
	calculateRequestLogCost,
} from "@/config/pricing.js";

import { db, eq, inArray, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type {
	BatchStats,
	DBUsageStats,
	InternalUsageStats,
} from "@/jobs/types.js";

export async function processProjectBillingBatch(
	projectId: string,
	organizationId: string,
	batchSize: number,
): Promise<BatchStats> {
	return await db.transaction(async (tx) => {
		const now = new Date();
		let totalCost = new Decimal(0);

		const requestLogs = await tx.query.requestLog.findMany({
			where: {
				processedAt: { isNull: true },
			},
			with: {
				deployment: {
					columns: {
						projectId: true,
					},
				},
			},
			limit: batchSize,
		});

		const projectRequestLogs = requestLogs.filter(
			(log) => log.deployment?.projectId === projectId,
		);

		let requestLogCost = new Decimal(0);
		const requestLogIds: string[] = [];

		for (const log of projectRequestLogs) {
			const cpuTimeMs = log.cpuTime ?? 0;
			const cost = calculateRequestLogCost(cpuTimeMs);
			requestLogCost = requestLogCost.plus(cost);
			requestLogIds.push(log.id);
		}

		if (requestLogIds.length > 0) {
			await tx
				.update(tables.requestLog)
				.set({ processedAt: now })
				.where(inArray(tables.requestLog.id, requestLogIds));
		}

		totalCost = totalCost.plus(requestLogCost);

		const remainingBatchSize = batchSize - projectRequestLogs.length;
		let liveLogCost = new Decimal(0);
		const liveLogIds: string[] = [];

		if (remainingBatchSize > 0) {
			const liveLogs = await tx.query.liveLog.findMany({
				where: {
					processedAt: { isNull: true },
				},
				with: {
					deployment: {
						columns: {
							projectId: true,
						},
					},
				},
				limit: remainingBatchSize,
			});

			const projectLiveLogs = liveLogs.filter(
				(log) => log.deployment?.projectId === projectId,
			);

			for (const log of projectLiveLogs) {
				let cost = calculateLiveLogCost();

				if (log.price) {
					const aiCost = new Decimal(log.price);
					cost = cost.plus(aiCost);
				}

				liveLogCost = liveLogCost.plus(cost);
				liveLogIds.push(log.id);
			}

			if (liveLogIds.length > 0) {
				await tx
					.update(tables.liveLog)
					.set({ processedAt: now })
					.where(inArray(tables.liveLog.id, liveLogIds));
			}

			totalCost = totalCost.plus(liveLogCost);
		}

		if (totalCost.greaterThan(0)) {
			const org = await tx.query.organization.findFirst({
				where: {
					id: { eq: organizationId },
				},
			});

			if (!org) {
				throw new Error(`Organization ${organizationId} not found`);
			}

			const currentCredits = new Decimal(org.credits || "0");
			const newCredits = currentCredits.minus(totalCost);

			await tx
				.update(tables.organization)
				.set({
					credits: newCredits.toString(),
				})
				.where(eq(tables.organization.id, organizationId));

			logger.info("Updated organization credits", {
				organizationId,
				previousCredits: currentCredits.toString(),
				deducted: totalCost.toString(),
				newCredits: newCredits.toString(),
			});
		}

		return {
			requestLogsProcessed: requestLogIds.length,
			liveLogsProcessed: liveLogIds.length,
			creditsDeducted: totalCost.toString(),
			organizationUpdated: totalCost.greaterThan(0),
		};
	});
}

export async function processInternalUsageBilling(
	organizationId: string,
	batchSize: number,
): Promise<InternalUsageStats> {
	return await db.transaction(async (tx) => {
		const now = new Date();
		let totalCost = new Decimal(0);

		const internalUsageLogs = await tx.query.internalUsageLog.findMany({
			where: {
				organizationId: { eq: organizationId },
				processedAt: { isNull: true },
			},
			limit: batchSize,
		});

		const logIds: string[] = [];

		for (const log of internalUsageLogs) {
			if (log.price) {
				const cost = new Decimal(log.price);
				totalCost = totalCost.plus(cost);
			}
			logIds.push(log.id);
		}

		if (logIds.length > 0) {
			await tx
				.update(tables.internalUsageLog)
				.set({ processedAt: now })
				.where(inArray(tables.internalUsageLog.id, logIds));
		}

		if (totalCost.greaterThan(0)) {
			const org = await tx.query.organization.findFirst({
				where: {
					id: { eq: organizationId },
				},
			});

			if (!org) {
				throw new Error(`Organization ${organizationId} not found`);
			}

			const currentCredits = new Decimal(org.credits || "0");
			const newCredits = currentCredits.minus(totalCost);

			await tx
				.update(tables.organization)
				.set({
					credits: newCredits.toString(),
				})
				.where(eq(tables.organization.id, organizationId));

			logger.info("Updated organization credits for internal usage", {
				organizationId,
				previousCredits: currentCredits.toString(),
				deducted: totalCost.toString(),
				newCredits: newCredits.toString(),
			});
		}

		return {
			internalUsageLogsProcessed: logIds.length,
			creditsDeducted: totalCost.toString(),
			organizationUpdated: totalCost.greaterThan(0),
		};
	});
}

export async function processDBUsageBilling(
	organizationId: string,
	batchSize: number,
): Promise<DBUsageStats> {
	return await db.transaction(async (tx) => {
		const now = new Date();
		let totalCost = new Decimal(0);

		const dbUsageLogs = await tx.query.dbUsageLog.findMany({
			where: {
				organizationId: { eq: organizationId },
				processedAt: { isNull: true },
			},
			limit: batchSize,
		});

		const logIds: string[] = [];

		for (const log of dbUsageLogs) {
			if (log.price) {
				// Use pre-calculated price if available
				const cost = new Decimal(log.price);
				totalCost = totalCost.plus(cost);
			} else {
				// Calculate price if not already set
				const cost = calculateDBCost(log.rowsRead, log.rowsWritten);
				totalCost = totalCost.plus(cost);
			}
			logIds.push(log.id);
		}

		if (logIds.length > 0) {
			await tx
				.update(tables.dbUsageLog)
				.set({ processedAt: now })
				.where(inArray(tables.dbUsageLog.id, logIds));
		}

		if (totalCost.greaterThan(0)) {
			const org = await tx.query.organization.findFirst({
				where: {
					id: { eq: organizationId },
				},
			});

			if (!org) {
				throw new Error(`Organization ${organizationId} not found`);
			}

			const currentCredits = new Decimal(org.credits || "0");
			const newCredits = currentCredits.minus(totalCost);

			await tx
				.update(tables.organization)
				.set({
					credits: newCredits.toString(),
				})
				.where(eq(tables.organization.id, organizationId));

			logger.info("Updated organization credits for DB usage", {
				organizationId,
				previousCredits: currentCredits.toString(),
				deducted: totalCost.toString(),
				newCredits: newCredits.toString(),
			});
		}

		return {
			dbUsageLogsProcessed: logIds.length,
			creditsDeducted: totalCost.toString(),
			organizationUpdated: totalCost.greaterThan(0),
		};
	});
}
