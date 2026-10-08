import {
	and,
	db,
	eq,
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
}

async function sleep(ms: number): Promise<void> {
	await new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});
}

/**
 * Resolve organizations grouped by retention class.
 *
 * Deployment ids are deliberately *not* materialised here — the deployment-
 * scoped deletes below reach them through a subquery instead. Fetching every
 * deployment of every organization on a plan grew linearly and forever.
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

		groups.push({
			plan: plan as OrganizationPlan,
			cutoff: new Date(now - retentionDays * DAY_MS),
			organizationIds,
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

/**
 * Deployment ids belonging to the group's organizations, as a subquery.
 *
 * Kept as a subquery so Postgres resolves it inline; materialising the id list
 * in the worker meant fetching every deployment on the plan once per table,
 * every run.
 */
function deploymentIdsFor(
	tx: Parameters<Parameters<typeof withStatementTimeout>[1]>[0],
	group: RetentionGroup,
) {
	return tx
		.select({ id: tables.deployment.id })
		.from(tables.deployment)
		.innerJoin(
			tables.project,
			eq(tables.project.id, tables.deployment.projectId),
		)
		.where(inArray(tables.project.organizationId, group.organizationIds));
}

/**
 * Expired request logs are found per deployment through a lateral join on the
 * `(deployment_id, timestamp)` index; the `orderBy` keeps the planner on that
 * index even when one deployment dominates the table statistics. Filtering the
 * whole table by age instead made Postgres walk every expired row of other
 * plans (Pro, Enterprise) looking for matches, which hit the statement timeout
 * once the plan's own backlog was drained.
 */
async function cleanupRequestLogs(group: RetentionGroup): Promise<number> {
	const { deleted } = await deleteBatched("request_log", async () => {
		const result = await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) => {
			const expired = tx
				.select({ id: tables.requestLog.id })
				.from(tables.requestLog)
				.where(
					and(
						eq(tables.requestLog.deploymentId, tables.deployment.id),
						lt(tables.requestLog.timestamp, group.cutoff),
					),
				)
				.orderBy(tables.requestLog.timestamp)
				.limit(DELETE_BATCH_SIZE)
				.as("expired");

			return tx
				.delete(tables.requestLog)
				.where(
					inArray(
						tables.requestLog.id,
						tx
							.select({ id: expired.id })
							.from(tables.deployment)
							.innerJoin(
								tables.project,
								eq(tables.project.id, tables.deployment.projectId),
							)
							.crossJoinLateral(expired)
							.where(
								inArray(tables.project.organizationId, group.organizationIds),
							)
							.limit(DELETE_BATCH_SIZE),
					),
				);
		});
		return result.rowCount ?? 0;
	});

	return deleted;
}

async function cleanupLiveLogs(group: RetentionGroup): Promise<number> {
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
								inArray(
									tables.liveLog.deploymentId,
									deploymentIdsFor(tx, group),
								),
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
	// fully handled, so no usage is ever dropped before it is accounted for.
	// Billing is tracked by billedAt; processedAt only means "ingested".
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
								isNotNull(tables.dbUsageLog.billedAt),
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
 * Per-visitor rows exist only to make unique-visitor counts additive; the
 * derived totals live in project_analytics_hourly, so these can go as soon as
 * their bucket ages out.
 */
async function cleanupAnalyticsVisitors(
	group: RetentionGroup,
): Promise<number> {
	const { deleted } = await deleteBatched("analytics_visitor", async () => {
		const result = await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) =>
			tx.delete(tables.analyticsVisitor).where(
				inArray(
					tables.analyticsVisitor.deploymentId,
					tx
						.select({ id: tables.analyticsVisitor.deploymentId })
						.from(tables.analyticsVisitor)
						.where(
							and(
								inArray(
									tables.analyticsVisitor.deploymentId,
									deploymentIdsFor(tx, group),
								),
								lt(tables.analyticsVisitor.periodStart, group.cutoff),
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

async function cleanupAnalyticsBreakdowns(
	group: RetentionGroup,
): Promise<number> {
	const { deleted } = await deleteBatched("analytics_breakdown", async () => {
		const result = await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) =>
			tx.delete(tables.analyticsBreakdown).where(
				inArray(
					tables.analyticsBreakdown.deploymentId,
					tx
						.select({ id: tables.analyticsBreakdown.deploymentId })
						.from(tables.analyticsBreakdown)
						.where(
							and(
								inArray(
									tables.analyticsBreakdown.deploymentId,
									deploymentIdsFor(tx, group),
								),
								lt(tables.analyticsBreakdown.periodStart, group.cutoff),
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
 * Enforce per-plan data retention on the log and analytics detail tables.
 * Runs as a locked worker job; deletes happen in small batches so the cleanup
 * never starves foreground traffic.
 */
export async function processLogRetentionJob(): Promise<void> {
	const groups = await getRetentionGroups();
	const failures: { step: string; error: unknown }[] = [];

	// A failing table (e.g. a statement timeout) must not block cleanup of the
	// remaining tables; failures are collected and rethrown once at the end.
	const runStep = async (
		table: string,
		group: RetentionGroup,
		cleanup: (group: RetentionGroup) => Promise<number>,
	): Promise<number> => {
		try {
			return await cleanup(group);
		} catch (error) {
			logger.warn("Log retention step failed", {
				table,
				plan: group.plan,
				error,
			});
			failures.push({ step: `${group.plan}:${table}`, error });
			return 0;
		}
	};

	for (const group of groups) {
		const requestLogsDeleted = await runStep(
			"request_log",
			group,
			cleanupRequestLogs,
		);
		const liveLogsDeleted = await runStep("live_log", group, cleanupLiveLogs);
		const dbUsageLogsDeleted = await runStep(
			"db_usage_log",
			group,
			cleanupDbUsageLogs,
		);
		const visitorsDeleted = await runStep(
			"analytics_visitor",
			group,
			cleanupAnalyticsVisitors,
		);
		const breakdownsDeleted = await runStep(
			"analytics_breakdown",
			group,
			cleanupAnalyticsBreakdowns,
		);

		const totalDeleted =
			requestLogsDeleted +
			liveLogsDeleted +
			dbUsageLogsDeleted +
			visitorsDeleted +
			breakdownsDeleted;
		if (totalDeleted > 0) {
			logger.info("Log retention cleanup completed for plan", {
				plan: group.plan,
				retentionCutoff: group.cutoff.toISOString(),
				requestLogsDeleted,
				liveLogsDeleted,
				dbUsageLogsDeleted,
				visitorsDeleted,
				breakdownsDeleted,
			});
		}
	}

	if (failures.length > 0) {
		throw new AggregateError(
			failures.map((failure) => failure.error),
			`Log retention steps failed: ${failures.map((failure) => failure.step).join(", ")}`,
		);
	}
}
