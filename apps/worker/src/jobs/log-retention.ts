import {
	and,
	db,
	eq,
	inArray,
	isNotNull,
	lt,
	sql,
	tables,
	withStatementTimeout,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { resolveLogRetentionDays } from "@meetploy/shared";
import { cleanupExpiredProductAnalytics } from "@meetploy/tools";
import {
	cleanupExpiredWebAnalytics,
	cleanupWebAnalyticsBeyondRetention,
} from "@meetploy/tools/web-analytics";

import type { SQLWrapper } from "@meetploy/db";

const DAY_MS = 24 * 60 * 60 * 1000;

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
	/** The plan, suffixed with the window when organizations override it. */
	label: string;
	retentionDays: number;
	cutoff: Date;
	organizationIds: string[];
}

type RetentionTx = Parameters<Parameters<typeof withStatementTimeout>[1]>[0];
type LogTable = typeof tables.requestLog | typeof tables.liveLog;

async function sleep(ms: number): Promise<void> {
	await new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});
}

/**
 * Resolve organizations grouped by retention window: the plan default, or the
 * organization's own `logRetentionDays`. Shortest windows run first.
 *
 * Deployment ids are deliberately *not* materialised here — the deployment-
 * scoped deletes below reach them through a subquery instead. Fetching every
 * deployment of every organization on a plan grew linearly and forever.
 */
async function getRetentionGroups(): Promise<RetentionGroup[]> {
	const now = Date.now();
	const organizations = await db.query.organization.findMany({
		columns: { id: true, plan: true, logRetentionDays: true },
	});

	const groups = new Map<string, RetentionGroup>();
	for (const organization of organizations) {
		const retentionDays = resolveLogRetentionDays(
			organization.plan,
			organization.logRetentionDays,
		);
		const label =
			organization.logRetentionDays === null
				? organization.plan
				: `${organization.plan}/${retentionDays}d`;
		const group = groups.get(label);
		if (group) {
			group.organizationIds.push(organization.id);
		} else {
			groups.set(label, {
				label,
				retentionDays,
				cutoff: new Date(now - retentionDays * DAY_MS),
				organizationIds: [organization.id],
			});
		}
	}

	return [...groups.values()].sort((a, b) => a.retentionDays - b.retentionDays);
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

function logTableName(table: LogTable): string {
	return table === tables.requestLog ? "request_log" : "live_log";
}

/** Delete the log rows the `ids` subquery selects, by primary key. */
async function deleteLogRows(
	tx: RetentionTx,
	table: LogTable,
	ids: SQLWrapper,
): Promise<number> {
	if (table === tables.requestLog) {
		// A diagnostics correlation link only means something while the log
		// row it points at exists, so it expires with it. Deleting both in
		// one statement — by primary key, from the ids this batch actually
		// removed — keeps orphans from accumulating at the rate logs expire,
		// which no after-the-fact orphan scan can keep up with.
		const result = await tx.execute<{ count: number }>(sql`
			with deleted as (
				delete from ${tables.requestLog}
				where ${tables.requestLog.id} = ANY(ARRAY(${ids}))
				returning ${tables.requestLog.requestId}
			), links as (
				delete from ${tables.requestLogCorrelation}
				where ${tables.requestLogCorrelation.requestId} = ANY(ARRAY(
					select request_id from deleted where request_id is not null
				))
			)
			select count(*)::int as count from deleted`);
		return result.rows[0]?.count ?? 0;
	}

	// An array makes this a bounded primary-key lookup, rather than a
	// semi-join that can scan the entire delete target for a small batch.
	const result = await tx
		.delete(table)
		.where(sql`${table.id} = ANY(ARRAY(${ids}))`);
	return result.rowCount ?? 0;
}

/**
 * Probe expired logs per deployment using its retention-time index. Ordering
 * and limiting inside the lateral subquery avoids scanning retained rows;
 * the outer limit bounds the whole delete batch.
 */
async function cleanupDeploymentLogs(
	group: RetentionGroup,
	table: LogTable,
	retentionColumn:
		| typeof tables.requestLog.timestamp
		| typeof tables.liveLog.createdAt,
): Promise<number> {
	const { deleted } = await deleteBatched(logTableName(table), async () => {
		return await withStatementTimeout(DELETE_TIMEOUT_MS, async (tx) => {
			const expired = tx
				.select({ id: table.id })
				.from(table)
				.where(
					and(
						eq(table.deploymentId, tables.deployment.id),
						lt(retentionColumn, group.cutoff),
					),
				)
				.orderBy(retentionColumn)
				.limit(DELETE_BATCH_SIZE)
				.as("expired");

			const expiredIds = tx
				.select({ id: expired.id })
				.from(tables.deployment)
				.innerJoin(
					tables.project,
					eq(tables.project.id, tables.deployment.projectId),
				)
				.crossJoinLateral(expired)
				.where(inArray(tables.project.organizationId, group.organizationIds))
				.limit(DELETE_BATCH_SIZE);

			return await deleteLogRows(tx, table, expiredIds);
		});
	});

	return deleted;
}

/**
 * Deployments that no longer exist but still own rows in a log table.
 *
 * Purging a deleted project cascades its deployments away, and plan retention
 * reaches logs only through a deployment's organization, so these rows would
 * otherwise be kept forever. The recursive query is a loose index scan: one
 * descent of the deployment-leading index per distinct deployment, instead of
 * reading every log row.
 */
async function findOrphanedLogDeployments(table: LogTable): Promise<string[]> {
	return await withStatementTimeout(DELETE_TIMEOUT_MS, async (tx) => {
		const result = await tx.execute<{ deployment_id: string }>(sql`
			with recursive owners as (
				(select ${table.deploymentId} as id from ${table} order by ${table.deploymentId} limit 1)
				union all
				select (
					select ${table.deploymentId} from ${table}
					where ${table.deploymentId} > owners.id
					order by ${table.deploymentId} limit 1
				)
				from owners where owners.id is not null
			)
			select owners.id as deployment_id from owners
			where owners.id is not null
				and not exists (
					select 1 from ${tables.deployment} where ${tables.deployment.id} = owners.id
				)`);
		return result.rows.map((row) => row.deployment_id);
	});
}

async function cleanupOrphanedLogs(table: LogTable): Promise<number> {
	const deploymentIds = await findOrphanedLogDeployments(table);
	if (deploymentIds.length === 0) {
		return 0;
	}

	const { deleted } = await deleteBatched(
		`${logTableName(table)}:orphaned`,
		async () =>
			await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) =>
				deleteLogRows(
					tx,
					table,
					tx
						.select({ id: table.id })
						.from(table)
						.where(inArray(table.deploymentId, deploymentIds))
						.limit(DELETE_BATCH_SIZE),
				),
			),
	);

	return deleted;
}

async function cleanupRequestLogs(group: RetentionGroup): Promise<number> {
	return await cleanupDeploymentLogs(
		group,
		tables.requestLog,
		tables.requestLog.timestamp,
	);
}

async function cleanupLiveLogs(group: RetentionGroup): Promise<number> {
	return await cleanupDeploymentLogs(
		group,
		tables.liveLog,
		tables.liveLog.createdAt,
	);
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
 * Delete a plan's expired hour buckets from a composite-key analytics table.
 *
 * Rows are addressed by ctid: matching on deployment_id alone also deleted the
 * deployment's in-window rows. The lateral probe walks each deployment's
 * primary key from its oldest bucket, so retained rows are never scanned.
 */
async function cleanupAnalyticsRows(
	group: RetentionGroup,
	table: typeof tables.analyticsVisitor | typeof tables.analyticsBreakdown,
): Promise<number> {
	const label =
		table === tables.analyticsVisitor
			? "analytics_visitor"
			: "analytics_breakdown";
	const { deleted } = await deleteBatched(label, async () => {
		const result = await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) => {
			const expired = tx
				.select({ rowId: sql<string>`${table}.ctid`.as("row_id") })
				.from(table)
				.where(
					and(
						eq(table.deploymentId, tables.deployment.id),
						lt(table.periodStart, group.cutoff),
					),
				)
				.orderBy(table.periodStart)
				.limit(DELETE_BATCH_SIZE)
				.as("expired");

			const expiredRowIds = tx
				.select({ rowId: expired.rowId })
				.from(tables.deployment)
				.innerJoin(
					tables.project,
					eq(tables.project.id, tables.deployment.projectId),
				)
				.crossJoinLateral(expired)
				.where(inArray(tables.project.organizationId, group.organizationIds))
				.limit(DELETE_BATCH_SIZE);

			return tx
				.delete(table)
				.where(sql`${table}.ctid = ANY(ARRAY(${expiredRowIds}))`);
		});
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
	return await cleanupAnalyticsRows(group, tables.analyticsVisitor);
}

async function cleanupAnalyticsBreakdowns(
	group: RetentionGroup,
): Promise<number> {
	return await cleanupAnalyticsRows(group, tables.analyticsBreakdown);
}

/** Web analytics rows older than the organization's current retention. */
async function cleanupWebAnalyticsRetention(
	group: RetentionGroup,
): Promise<number> {
	const { deleted } = await deleteBatched("web_analytics_retention", () =>
		cleanupWebAnalyticsBeyondRetention(
			group.organizationIds,
			group.cutoff,
			DELETE_BATCH_SIZE,
		),
	);
	return deleted;
}

/** Received email is kept for this long on every plan. */
const EMAIL_INBOUND_RETENTION_DAYS = 30;
/** The stored raw messages expire after this long, so their keys are cleared. */
const EMAIL_INBOUND_OBJECT_DAYS = 14;

async function cleanupEmailInbound(): Promise<number> {
	const cutoff = new Date(Date.now() - EMAIL_INBOUND_RETENTION_DAYS * DAY_MS);
	const { deleted } = await deleteBatched("email_inbound", async () => {
		const result = await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) =>
			tx
				.delete(tables.emailInbound)
				.where(
					inArray(
						tables.emailInbound.id,
						tx
							.select({ id: tables.emailInbound.id })
							.from(tables.emailInbound)
							.where(lt(tables.emailInbound.createdAt, cutoff))
							.limit(DELETE_BATCH_SIZE),
					),
				),
		);
		return result.rowCount ?? 0;
	});
	return deleted;
}

async function cleanupEmailReplyRelays(): Promise<number> {
	const now = new Date();
	const { deleted } = await deleteBatched("email_reply_relay", async () => {
		const result = await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) =>
			tx
				.delete(tables.emailReplyRelay)
				.where(
					inArray(
						tables.emailReplyRelay.id,
						tx
							.select({ id: tables.emailReplyRelay.id })
							.from(tables.emailReplyRelay)
							.where(lt(tables.emailReplyRelay.expiresAt, now))
							.limit(DELETE_BATCH_SIZE),
					),
				),
		);
		return result.rowCount ?? 0;
	});
	return deleted;
}

async function expireEmailInboundObjects(): Promise<number> {
	const cutoff = new Date(Date.now() - EMAIL_INBOUND_OBJECT_DAYS * DAY_MS);
	const { deleted } = await deleteBatched("email_inbound.s3_key", async () => {
		const result = await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) =>
			tx
				.update(tables.emailInbound)
				.set({ s3Key: null })
				.where(
					inArray(
						tables.emailInbound.id,
						tx
							.select({ id: tables.emailInbound.id })
							.from(tables.emailInbound)
							.where(
								and(
									lt(tables.emailInbound.createdAt, cutoff),
									isNotNull(tables.emailInbound.s3Key),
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
				group: group.label,
				error,
			});
			failures.push({ step: `${group.label}:${table}`, error });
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

		const webAnalyticsDeleted = await runStep(
			"web_analytics",
			group,
			cleanupWebAnalyticsRetention,
		);

		const totalDeleted =
			webAnalyticsDeleted +
			requestLogsDeleted +
			liveLogsDeleted +
			dbUsageLogsDeleted +
			visitorsDeleted +
			breakdownsDeleted;
		if (totalDeleted > 0) {
			logger.info("Log retention cleanup completed for group", {
				group: group.label,
				retentionDays: group.retentionDays,
				retentionCutoff: group.cutoff.toISOString(),
				requestLogsDeleted,
				liveLogsDeleted,
				dbUsageLogsDeleted,
				visitorsDeleted,
				breakdownsDeleted,
				webAnalyticsDeleted,
			});
		}
	}

	for (const [step, cleanup] of [
		["request_log:orphaned", () => cleanupOrphanedLogs(tables.requestLog)],
		["live_log:orphaned", () => cleanupOrphanedLogs(tables.liveLog)],
		[
			"product_analytics_event",
			async () =>
				(
					await deleteBatched("product_analytics_event", () =>
						cleanupExpiredProductAnalytics(DELETE_BATCH_SIZE),
					)
				).deleted,
		],
		[
			"web_analytics",
			async () =>
				(
					await deleteBatched("web_analytics", () =>
						cleanupExpiredWebAnalytics(DELETE_BATCH_SIZE),
					)
				).deleted,
		],
		["email_inbound", cleanupEmailInbound],
		["email_inbound.s3_key", expireEmailInboundObjects],
		["email_reply_relay", cleanupEmailReplyRelays],
	] as const) {
		try {
			const count = await cleanup();
			if (count > 0) {
				logger.info("Retention cleanup completed", { step, count });
			}
		} catch (error) {
			logger.warn("Log retention step failed", { table: step, error });
			failures.push({ step, error });
		}
	}

	if (failures.length > 0) {
		throw new AggregateError(
			failures.map((failure) => failure.error),
			`Log retention steps failed: ${failures.map((failure) => failure.step).join(", ")}`,
		);
	}
}
