import {
	and,
	db,
	inArray,
	isNotNull,
	lt,
	OrganizationPlan,
	tables,
	withStatementTimeout,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Data retention per organization plan, matching the pricing page promises.
 * Enterprise has unlimited retention and is never cleaned up.
 */
const PLAN_RETENTION_DAYS: Partial<Record<OrganizationPlan, number>> = {
	[OrganizationPlan.FREE]: 3,
	[OrganizationPlan.PRO]: 90,
};

/** Rows deleted per statement. Kept small so each delete stays cheap. */
const DELETE_BATCH_SIZE = 2000;
/**
 * Max delete batches per table per job run. Bounds how much cleanup work a
 * single run performs so the job never monopolizes the database; the hourly
 * schedule drains any backlog over subsequent runs.
 */
const MAX_BATCHES_PER_TABLE = 25;
/** Per-statement timeout so a slow delete fails fast instead of piling up. */
const DELETE_TIMEOUT_MS = 30_000;
/** Pause between delete batches to leave room for foreground queries. */
const BATCH_PAUSE_MS = 250;

interface RetentionGroup {
	plan: OrganizationPlan;
	cutoff: Date;
	organizationIds: string[];
	deploymentIds: string[];
}

async function sleep(ms: number): Promise<void> {
	await new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});
}

/**
 * Resolve organizations grouped by retention class, along with the deployment
 * ids belonging to them (used for the deployment-scoped log tables).
 */
async function getRetentionGroups(): Promise<RetentionGroup[]> {
	const now = Date.now();
	const groups: RetentionGroup[] = [];

	for (const [plan, retentionDays] of Object.entries(PLAN_RETENTION_DAYS)) {
		const organizations = await db.query.organization.findMany({
			where: {
				plan: { eq: plan as OrganizationPlan },
			},
			columns: {
				id: true,
			},
		});

		const organizationIds = organizations.map((o) => o.id);
		if (organizationIds.length === 0) {
			continue;
		}

		const projects = await db.query.project.findMany({
			where: {
				organizationId: { in: organizationIds },
			},
			columns: {
				id: true,
			},
		});

		const projectIds = projects.map((p) => p.id);
		const deployments =
			projectIds.length > 0
				? await db.query.deployment.findMany({
						where: {
							projectId: { in: projectIds },
						},
						columns: {
							id: true,
						},
					})
				: [];

		groups.push({
			plan: plan as OrganizationPlan,
			cutoff: new Date(now - retentionDays * DAY_MS),
			organizationIds,
			deploymentIds: deployments.map((d) => d.id),
		});
	}

	return groups;
}

/**
 * Delete rows in bounded batches via an id subquery so each statement stays
 * small. Returns the number of deleted rows and whether more work remains.
 */
async function deleteBatched(
	label: string,
	deleteBatch: () => Promise<number>,
): Promise<{ deleted: number; hasMore: boolean }> {
	let deleted = 0;

	for (let batch = 0; batch < MAX_BATCHES_PER_TABLE; batch++) {
		const rowCount = await deleteBatch();
		deleted += rowCount;

		if (rowCount < DELETE_BATCH_SIZE) {
			return { deleted, hasMore: false };
		}

		await sleep(BATCH_PAUSE_MS);
	}

	logger.info("Log retention reached batch limit for this run", {
		table: label,
		deleted,
	});
	return { deleted, hasMore: true };
}

async function cleanupRequestLogs(group: RetentionGroup): Promise<number> {
	if (group.deploymentIds.length === 0) {
		return 0;
	}

	const { deleted } = await deleteBatched("request_log", async () => {
		const result = await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) =>
			tx.delete(tables.requestLog).where(
				inArray(
					tables.requestLog.id,
					tx
						.select({ id: tables.requestLog.id })
						.from(tables.requestLog)
						.where(
							and(
								inArray(tables.requestLog.deploymentId, group.deploymentIds),
								lt(tables.requestLog.createdAt, group.cutoff),
							),
						)
						.limit(DELETE_BATCH_SIZE),
				),
			),
		);
		return result.rowCount ?? 0;
	});

	return deleted;
}

async function cleanupLiveLogs(group: RetentionGroup): Promise<number> {
	if (group.deploymentIds.length === 0) {
		return 0;
	}

	const { deleted } = await deleteBatched("live_log", async () => {
		const result = await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) =>
			tx.delete(tables.liveLog).where(
				inArray(
					tables.liveLog.id,
					tx
						.select({ id: tables.liveLog.id })
						.from(tables.liveLog)
						.where(
							and(
								inArray(tables.liveLog.deploymentId, group.deploymentIds),
								lt(tables.liveLog.createdAt, group.cutoff),
							),
						)
						.limit(DELETE_BATCH_SIZE),
				),
			),
		);
		return result.rowCount ?? 0;
	});

	return deleted;
}

async function cleanupDbUsageLogs(group: RetentionGroup): Promise<number> {
	// Only delete entries that billing and insights aggregation have both
	// fully processed so no usage is ever dropped before it is accounted for.
	const { deleted } = await deleteBatched("db_usage_log", async () => {
		const result = await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) =>
			tx.delete(tables.dbUsageLog).where(
				inArray(
					tables.dbUsageLog.id,
					tx
						.select({ id: tables.dbUsageLog.id })
						.from(tables.dbUsageLog)
						.where(
							and(
								inArray(
									tables.dbUsageLog.organizationId,
									group.organizationIds,
								),
								lt(tables.dbUsageLog.createdAt, group.cutoff),
								isNotNull(tables.dbUsageLog.processedAt),
								isNotNull(tables.dbUsageLog.insightsProcessedAt),
							),
						)
						.limit(DELETE_BATCH_SIZE),
				),
			),
		);
		return result.rowCount ?? 0;
	});

	return deleted;
}

/**
 * Cron executions are append-only telemetry: one row per tick, per binding,
 * forever. Nothing else deletes from this table, so a single `* * * * *` cron
 * adds ~525k rows a year on its own.
 */
async function cleanupCronExecutions(group: RetentionGroup): Promise<number> {
	const { deleted } = await deleteBatched("cron_execution", async () => {
		const result = await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) =>
			tx.delete(tables.cronExecution).where(
				inArray(
					tables.cronExecution.id,
					tx
						.select({ id: tables.cronExecution.id })
						.from(tables.cronExecution)
						.where(
							and(
								inArray(
									tables.cronExecution.organizationId,
									group.organizationIds,
								),
								lt(tables.cronExecution.triggeredAt, group.cutoff),
							),
						)
						.limit(DELETE_BATCH_SIZE),
				),
			),
		);
		return result.rowCount ?? 0;
	});

	return deleted;
}

/**
 * Enforce per-plan data retention on the log tables (request_log, live_log,
 * db_usage_log, cron_execution). Runs as a locked worker job; deletes happen
 * in small batches so the cleanup never starves foreground traffic.
 */
export async function processLogRetentionJob(): Promise<void> {
	const groups = await getRetentionGroups();

	for (const group of groups) {
		const requestLogsDeleted = await cleanupRequestLogs(group);
		const liveLogsDeleted = await cleanupLiveLogs(group);
		const dbUsageLogsDeleted = await cleanupDbUsageLogs(group);
		const cronExecutionsDeleted = await cleanupCronExecutions(group);

		const totalDeleted =
			requestLogsDeleted +
			liveLogsDeleted +
			dbUsageLogsDeleted +
			cronExecutionsDeleted;
		if (totalDeleted > 0) {
			logger.info("Log retention cleanup completed for plan", {
				plan: group.plan,
				retentionCutoff: group.cutoff.toISOString(),
				requestLogsDeleted,
				liveLogsDeleted,
				dbUsageLogsDeleted,
				cronExecutionsDeleted,
			});
		}
	}
}
