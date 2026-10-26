import { Decimal } from "decimal.js";

import {
	calculateDBCost,
	calculateLiveLogCost,
	calculateRequestLogCost,
	calculateWorkflowInvocationCost,
} from "@/config/pricing.js";

import { db, inArray, sql, tables, type SQL } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { resolveMonthlyCpuAllowanceMs } from "@meetploy/shared";

import type {
	DBUsageStats,
	InternalUsageStats,
	LogBillingStats,
} from "@/jobs/types.js";

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Hold one lock from selection through the billed marker and credit update.
// The outer Redis job lock can expire; this lock follows transaction lifetime.
async function lockBillingBatch(tx: DbTransaction): Promise<void> {
	await tx.execute(sql`select pg_advisory_xact_lock(1819242087)`);
}

/**
 * Deduct credits in a single statement so concurrent billing runs cannot lose
 * an update.
 *
 * `credits` is a text column, so it is cast to numeric for the arithmetic and
 * back for storage. Reading the balance into JS and writing it back — which is
 * what this replaces — let two workers each read the same balance and each
 * write their own result, silently discarding one of the deductions.
 */
async function deductCredits(
	tx: DbTransaction,
	organizationId: string,
	amount: Decimal,
): Promise<void> {
	if (!amount.greaterThan(0)) {
		return;
	}

	await tx.execute(sql`
		update organization
		set credits = ((credits)::numeric - (${amount.toString()})::numeric)::text,
			updated_at = now()
		where id = ${organizationId}
	`);

	logger.info("Deducted organization credits", {
		organizationId,
		deducted: amount.toString(),
	});
}

// Start of the current calendar month, in the UTC wall time timestamps are
// stored in.
const CURRENT_PERIOD_SQL = sql.raw(
	"date_trunc('month', now() at time zone 'utc')",
);

/** SQL for the organization's monthly CPU allowance; null means none. */
function cpuAllowanceSql(): SQL {
	const allowance = resolveMonthlyCpuAllowanceMs(process.env);
	const value = (ms: number | undefined) =>
		ms === undefined ? sql`null::bigint` : sql`${ms}::bigint`;
	return sql`(case plan when 'enterprise' then ${value(allowance.enterprise)} when 'pro' then ${value(allowance.pro)} else ${value(allowance.free)} end)`;
}

/**
 * Add billed CPU time to the organization's usage for the current month, and
 * mark it over its allowance once the total passes it.
 */
async function recordCpuUsage(
	tx: DbTransaction,
	organizationId: string,
	cpuMs: number,
): Promise<void> {
	if (cpuMs <= 0) {
		return;
	}
	const amount = Math.round(cpuMs);
	const usage = sql`(case when usage_period_start = ${CURRENT_PERIOD_SQL} then usage_cpu_ms + ${amount}::bigint else ${amount}::bigint end)`;
	const usageAgain = sql`(case when usage_period_start = ${CURRENT_PERIOD_SQL} then usage_cpu_ms + ${amount}::bigint else ${amount}::bigint end)`;
	await tx.execute(sql`
		update organization
		set usage_cpu_ms = ${usage},
			usage_period_start = ${CURRENT_PERIOD_SQL},
			usage_limited_at = case
				when ${cpuAllowanceSql()} is not null and ${usageAgain} > ${cpuAllowanceSql()}
					then coalesce(usage_limited_at, now())
				else null
			end
		where id = ${organizationId}
	`);
}

/**
 * Start a new usage period for organizations whose month has ended, and lift
 * the limit of those back within their allowance, e.g. after an upgrade.
 * Returns how many organizations had their limit lifted.
 */
export async function refreshUsageLimits(): Promise<number> {
	await db.execute(sql`
		update organization
		set usage_cpu_ms = 0,
			usage_period_start = ${CURRENT_PERIOD_SQL},
			usage_limited_at = null
		where usage_period_start < ${CURRENT_PERIOD_SQL}
	`);
	const lifted = await db.execute(sql`
		update organization
		set usage_limited_at = null
		where usage_limited_at is not null
			and (${cpuAllowanceSql()} is null or usage_cpu_ms <= ${cpuAllowanceSql()})
		returning id
	`);
	return lifted.rows.length;
}

/**
 * Bill one batch of request and live logs.
 *
 * Unlike the previous per-project version, this reads a single global batch and
 * groups it by organization in memory. The old shape fetched an unfiltered
 * batch once per project and then discarded the rows belonging to other
 * projects, so with N projects pending it re-read the same rows N times.
 */
export async function processLogBillingBatch(
	batchSize: number,
): Promise<LogBillingStats> {
	return await db.transaction(async (tx) => {
		await lockBillingBatch(tx);
		const now = new Date();
		const costByOrganization = new Map<string, Decimal>();
		const cpuByOrganization = new Map<string, number>();

		const addCost = (organizationId: string, cost: Decimal): void => {
			const current = costByOrganization.get(organizationId) ?? new Decimal(0);
			costByOrganization.set(organizationId, current.plus(cost));
		};

		const requestLogs = await tx.query.requestLog.findMany({
			where: {
				billedAt: { isNull: true },
			},
			columns: { id: true, cpuTime: true, deploymentId: true, trigger: true },
			orderBy: { createdAt: "asc" },
			limit: batchSize,
		});

		const liveLogs = await tx.query.liveLog.findMany({
			where: {
				billedAt: { isNull: true },
			},
			columns: { id: true, price: true, deploymentId: true },
			orderBy: { createdAt: "asc" },
			limit: batchSize,
		});

		const deploymentIds = [
			...new Set([
				...requestLogs.map((log) => log.deploymentId),
				...liveLogs.map((log) => log.deploymentId),
			]),
		];
		const deployments =
			deploymentIds.length > 0
				? await tx.query.deployment.findMany({
						where: { id: { in: deploymentIds } },
						columns: { id: true },
						with: {
							project: {
								columns: { organizationId: true },
							},
						},
					})
				: [];
		const organizationByDeployment = new Map(
			deployments.flatMap((deployment) =>
				deployment.project
					? [[deployment.id, deployment.project.organizationId] as const]
					: [],
			),
		);

		for (const log of requestLogs) {
			const organizationId = organizationByDeployment.get(log.deploymentId);

			// Orphaned rows — the deployment or project is gone — are still marked
			// billed. Leaving them would make them permanently unbillable *and* have
			// them rescanned by every subsequent run.
			if (organizationId) {
				addCost(
					organizationId,
					log.trigger === "workflow"
						? calculateWorkflowInvocationCost(log.cpuTime ?? 0)
						: calculateRequestLogCost(log.cpuTime ?? 0),
				);
				cpuByOrganization.set(
					organizationId,
					(cpuByOrganization.get(organizationId) ?? 0) + (log.cpuTime ?? 0),
				);
			}
		}

		for (const log of liveLogs) {
			const organizationId = organizationByDeployment.get(log.deploymentId);

			if (organizationId) {
				const cost = log.price
					? calculateLiveLogCost().plus(new Decimal(log.price))
					: calculateLiveLogCost();
				addCost(organizationId, cost);
			}
		}

		if (requestLogs.length > 0) {
			await tx
				.update(tables.requestLog)
				.set({ billedAt: now })
				.where(
					inArray(
						tables.requestLog.id,
						requestLogs.map((log) => log.id),
					),
				);
		}

		if (liveLogs.length > 0) {
			await tx
				.update(tables.liveLog)
				.set({ billedAt: now })
				.where(
					inArray(
						tables.liveLog.id,
						liveLogs.map((log) => log.id),
					),
				);
		}

		let totalCost = new Decimal(0);
		for (const [organizationId, cost] of costByOrganization) {
			await deductCredits(tx, organizationId, cost);
			totalCost = totalCost.plus(cost);
		}
		for (const [organizationId, cpuMs] of cpuByOrganization) {
			await recordCpuUsage(tx, organizationId, cpuMs);
		}

		return {
			requestLogsProcessed: requestLogs.length,
			liveLogsProcessed: liveLogs.length,
			organizationsUpdated: costByOrganization.size,
			creditsDeducted: totalCost.toString(),
			// A full batch on either side means there is very likely more waiting.
			hasMore: requestLogs.length >= batchSize || liveLogs.length >= batchSize,
		};
	});
}

export async function processInternalUsageBilling(
	organizationId: string,
	batchSize: number,
): Promise<InternalUsageStats> {
	return await db.transaction(async (tx) => {
		await lockBillingBatch(tx);
		const now = new Date();
		let totalCost = new Decimal(0);

		const internalUsageLogs = await tx.query.internalUsageLog.findMany({
			where: {
				organizationId: { eq: organizationId },
				billedAt: { isNull: true },
			},
			columns: { id: true, price: true },
			orderBy: { createdAt: "asc" },
			limit: batchSize,
		});

		const logIds: string[] = [];

		for (const log of internalUsageLogs) {
			if (log.price) {
				totalCost = totalCost.plus(new Decimal(log.price));
			}
			logIds.push(log.id);
		}

		if (logIds.length > 0) {
			await tx
				.update(tables.internalUsageLog)
				.set({ billedAt: now })
				.where(inArray(tables.internalUsageLog.id, logIds));
		}

		await deductCredits(tx, organizationId, totalCost);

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
		await lockBillingBatch(tx);
		const now = new Date();
		let totalCost = new Decimal(0);

		const dbUsageLogs = await tx.query.dbUsageLog.findMany({
			where: {
				organizationId: { eq: organizationId },
				billedAt: { isNull: true },
			},
			columns: { id: true, price: true, rowsRead: true, rowsWritten: true },
			orderBy: { createdAt: "asc" },
			limit: batchSize,
		});

		const logIds: string[] = [];

		for (const log of dbUsageLogs) {
			// Use the pre-calculated price when the producer set one.
			const cost = log.price
				? new Decimal(log.price)
				: calculateDBCost(log.rowsRead, log.rowsWritten);
			totalCost = totalCost.plus(cost);
			logIds.push(log.id);
		}

		if (logIds.length > 0) {
			await tx
				.update(tables.dbUsageLog)
				.set({ billedAt: now })
				.where(inArray(tables.dbUsageLog.id, logIds));
		}

		await deductCredits(tx, organizationId, totalCost);

		return {
			dbUsageLogsProcessed: logIds.length,
			creditsDeducted: totalCost.toString(),
			organizationUpdated: totalCost.greaterThan(0),
		};
	});
}
