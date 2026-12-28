import {
	and,
	db,
	isNotNull,
	sql,
	tables,
	withStatementTimeout,
} from "@meetploy/db";
import { EMAIL_INBOUND_OBJECT_DAYS } from "@meetploy/email";
import { logger } from "@meetploy/logger";
import { resolveLogRetentionDays } from "@meetploy/shared";
import { cleanupExpiredProductAnalytics } from "@meetploy/tools";
import {
	cleanupExpiredWebAnalytics,
	cleanupWebAnalyticsBeyondRetention,
} from "@meetploy/tools/web-analytics";

import type { SQL, SQLWrapper, Table } from "@meetploy/db";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Rows deleted per statement. Kept small so that no delete is slow. */
const DELETE_BATCH_SIZE = 500;
/**
 * Deployments or organizations one statement looks at. Finding out that a
 * deployment has nothing to delete costs an index probe, so a statement over
 * all of them is slow even if it deletes nothing.
 */
const OWNER_PAGE_SIZE = 500;
/**
 * Rows deleted per table and group in one run. Bounds how much cleanup work a
 * single run performs so the job never monopolizes the database; the hourly
 * schedule drains any backlog over subsequent runs.
 */
const MAX_ROWS_PER_TABLE = 50_000;
/** Web analytics deletes from two tables at once and counts both. */
const MAX_WEB_ANALYTICS_ROWS = 2 * MAX_ROWS_PER_TABLE;
/** Per-statement timeout so a slow delete fails fast instead of piling up. */
const DELETE_TIMEOUT_MS = 30_000;
/** Pause between delete batches to leave room for foreground queries. */
const BATCH_PAUSE_MS = 50;

interface RetentionGroup {
	/** The plan, suffixed with the window when organizations override it. */
	label: string;
	retentionDays: number;
	cutoff: Date;
	organizationIds: string[];
}

type RetentionTx = Parameters<Parameters<typeof withStatementTimeout>[1]>[0];
type LogTable = typeof tables.requestLog | typeof tables.liveLog;
type AnalyticsTable =
	| typeof tables.analyticsVisitor
	| typeof tables.analyticsBreakdown;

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
 * scoped deletes below read them a page at a time instead. Fetching every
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
 * Delete rows in bounded batches so each statement stays small: for every page
 * of owners, until none of their rows are left or the run's share of the table
 * is used up. Every batch commits on its own and nothing is remembered between
 * runs, so a run that breaks off is continued by the next one.
 */
async function deletePaged<Page>(
	label: string,
	pages: AsyncIterable<Page> | Iterable<Page>,
	deleteBatch: (page: Page) => Promise<number>,
	maxRows = MAX_ROWS_PER_TABLE,
): Promise<number> {
	let deleted = 0;

	for await (const page of pages) {
		let rowCount: number;
		do {
			if (deleted >= maxRows) {
				logger.info("Log retention reached batch limit for this run", {
					table: label,
					deleted,
				});
				return deleted;
			}
			rowCount = await deleteBatch(page);
			deleted += rowCount;
			await sleep(BATCH_PAUSE_MS);
		} while (rowCount >= DELETE_BATCH_SIZE);
	}

	return deleted;
}

async function deleteBatched(
	label: string,
	deleteBatch: () => Promise<number>,
	maxRows?: number,
): Promise<number> {
	return await deletePaged(label, [undefined], deleteBatch, maxRows);
}

/** A list as one parameter, however long it is. */
function textArray(values: readonly string[]): SQL {
	return sql`${sql.param(values)}::text[]`;
}

/** The ids of the group's deployments, a page at a time. */
async function* deploymentPages(
	group: RetentionGroup,
): AsyncGenerator<string[]> {
	let after = "";
	for (;;) {
		const deployments = await db.query.deployment.findMany({
			columns: { id: true },
			where: {
				id: { gt: after },
				project: {
					RAW: (project) =>
						sql`${project.organizationId} = any(${textArray(group.organizationIds)})`,
				},
			},
			orderBy: { id: "asc" },
			limit: OWNER_PAGE_SIZE,
		});
		const ids = deployments.map((deployment) => deployment.id);
		if (ids.length > 0) {
			yield ids;
		}
		if (ids.length < OWNER_PAGE_SIZE) {
			return;
		}
		after = ids[ids.length - 1];
	}
}

function* organizationPages(organizationIds: string[]): Generator<string[]> {
	for (
		let start = 0;
		start < organizationIds.length;
		start += OWNER_PAGE_SIZE
	) {
		yield organizationIds.slice(start, start + OWNER_PAGE_SIZE);
	}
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
 * Selects up to a batch of the owners' rows from before the cutoff. The probe
 * per owner walks an index on owner and time from the oldest row on, so
 * retained rows are not read; the outer limit bounds the whole batch.
 */
function expiredRows(options: {
	table: Table;
	key: SQLWrapper;
	owner: SQLWrapper;
	time: SQLWrapper;
	ownerIds: string[];
	cutoff: Date;
	where?: SQL;
}): SQL {
	const { table, key, owner, time, ownerIds, cutoff, where } = options;
	return sql`
		select expired.key from unnest(${textArray(ownerIds)}) as owner(id)
		cross join lateral (
			select ${key} as key from ${table}
			where ${owner} = owner.id
				and ${time} < ${cutoff.toISOString()}::timestamp
				${where ? sql`and ${where}` : sql``}
			order by ${time} limit ${DELETE_BATCH_SIZE}
		) expired
		limit ${DELETE_BATCH_SIZE}`;
}

async function cleanupDeploymentLogs(
	group: RetentionGroup,
	table: LogTable,
	retentionColumn:
		| typeof tables.requestLog.timestamp
		| typeof tables.liveLog.createdAt,
): Promise<number> {
	return await deletePaged(
		logTableName(table),
		deploymentPages(group),
		async (deploymentIds) =>
			await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) =>
				deleteLogRows(
					tx,
					table,
					expiredRows({
						table,
						key: table.id,
						owner: table.deploymentId,
						time: retentionColumn,
						ownerIds: deploymentIds,
						cutoff: group.cutoff,
					}),
				),
			),
	);
}

/**
 * Deployments that no longer exist but still own rows in a log table.
 *
 * Purging a deleted project cascades its deployments away, and plan retention
 * reaches logs only through a deployment's organization, so these rows would
 * otherwise be kept forever. The recursive query is a loose index scan: one
 * descent of the deployment-leading index per distinct deployment, instead of
 * reading every log row. Each statement takes a page of them.
 */
async function* orphanedLogDeploymentPages(
	table: LogTable,
): AsyncGenerator<string[]> {
	let after = "";
	for (;;) {
		const { rows } = await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) =>
			tx.execute<{ id: string; orphaned: boolean }>(sql`
				with recursive owners as (
					(
						select ${table.deploymentId} as id, 1 as position from ${table}
						where ${table.deploymentId} > ${after}
						order by ${table.deploymentId} limit 1
					)
					union all
					select (
						select ${table.deploymentId} from ${table}
						where ${table.deploymentId} > owners.id
						order by ${table.deploymentId} limit 1
					), owners.position + 1
					from owners
					where owners.id is not null and owners.position < ${OWNER_PAGE_SIZE}
				)
				select owners.id, not exists (
					select 1 from ${tables.deployment} where ${tables.deployment.id} = owners.id
				) as orphaned
				from owners where owners.id is not null
				order by owners.position`),
		);
		const orphaned = rows.filter((row) => row.orphaned).map((row) => row.id);
		if (orphaned.length > 0) {
			yield orphaned;
		}
		if (rows.length < OWNER_PAGE_SIZE) {
			return;
		}
		after = rows[rows.length - 1].id;
	}
}

async function cleanupOrphanedLogs(table: LogTable): Promise<number> {
	return await deletePaged(
		`${logTableName(table)}:orphaned`,
		orphanedLogDeploymentPages(table),
		async (deploymentIds) =>
			await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) =>
				deleteLogRows(
					tx,
					table,
					sql`
						select ${table.id} from ${table}
						where ${table.deploymentId} = any(${textArray(deploymentIds)})
						limit ${DELETE_BATCH_SIZE}`,
				),
			),
	);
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
	return await deletePaged(
		"db_usage_log",
		organizationPages(group.organizationIds),
		async (organizationIds) => {
			const result = await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) =>
				tx.delete(tables.dbUsageLog).where(
					sql`${tables.dbUsageLog.id} = any(array(${expiredRows({
						table: tables.dbUsageLog,
						key: tables.dbUsageLog.id,
						owner: tables.dbUsageLog.organizationId,
						time: tables.dbUsageLog.createdAt,
						ownerIds: organizationIds,
						cutoff: group.cutoff,
						where: and(
							isNotNull(tables.dbUsageLog.billedAt),
							isNotNull(tables.dbUsageLog.insightsProcessedAt),
						),
					})}))`,
				),
			);
			return result.rowCount ?? 0;
		},
	);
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
	table: AnalyticsTable,
): Promise<number> {
	return await deletePaged(
		table === tables.analyticsVisitor
			? "analytics_visitor"
			: "analytics_breakdown",
		deploymentPages(group),
		async (deploymentIds) => {
			const expired = expiredRows({
				table,
				key: sql`${table}.ctid`,
				owner: table.deploymentId,
				time: table.periodStart,
				ownerIds: deploymentIds,
				cutoff: group.cutoff,
			});
			const result = await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) =>
				tx.delete(table).where(sql`${table}.ctid = any(array(${expired}))`),
			);
			return result.rowCount ?? 0;
		},
	);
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
	return await deletePaged(
		"web_analytics_retention",
		organizationPages(group.organizationIds),
		(organizationIds) =>
			cleanupWebAnalyticsBeyondRetention(
				organizationIds,
				group.cutoff,
				DELETE_BATCH_SIZE,
			),
		MAX_WEB_ANALYTICS_ROWS,
	);
}

/** Received email is kept for this long on every plan. */
const EMAIL_INBOUND_RETENTION_DAYS = 30;

/** The organizations' email received more than `days` ago, up to a batch. */
function receivedBefore(
	organizationIds: string[],
	days: number,
	where?: SQL,
): SQL {
	return sql`${tables.emailInbound.id} = any(array(${expiredRows({
		table: tables.emailInbound,
		key: tables.emailInbound.id,
		owner: tables.emailInbound.organizationId,
		time: tables.emailInbound.createdAt,
		ownerIds: organizationIds,
		cutoff: new Date(Date.now() - days * DAY_MS),
		where,
	})}))`;
}

async function cleanupEmailInbound(organizationIds: string[]): Promise<number> {
	return await deletePaged(
		"email_inbound",
		organizationPages(organizationIds),
		async (page) => {
			const result = await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) =>
				tx
					.delete(tables.emailInbound)
					.where(receivedBefore(page, EMAIL_INBOUND_RETENTION_DAYS)),
			);
			return result.rowCount ?? 0;
		},
	);
}

async function expireEmailInboundObjects(
	organizationIds: string[],
): Promise<number> {
	return await deletePaged(
		"email_inbound.s3_key",
		organizationPages(organizationIds),
		async (page) => {
			const result = await withStatementTimeout(DELETE_TIMEOUT_MS, (tx) =>
				tx
					.update(tables.emailInbound)
					.set({ s3Key: null })
					.where(
						receivedBefore(
							page,
							EMAIL_INBOUND_OBJECT_DAYS,
							isNotNull(tables.emailInbound.s3Key),
						),
					),
			);
			return result.rowCount ?? 0;
		},
	);
}

/**
 * Enforce per-plan data retention on the log and analytics detail tables.
 * Runs as a locked worker job; deletes happen in small batches so the cleanup
 * never starves foreground traffic.
 */
export async function processLogRetentionJob(): Promise<void> {
	const groups = await getRetentionGroups();
	const organizationIds = groups.flatMap((group) => group.organizationIds);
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
			() =>
				deleteBatched("product_analytics_event", () =>
					cleanupExpiredProductAnalytics(DELETE_BATCH_SIZE),
				),
		],
		[
			"web_analytics",
			() =>
				deleteBatched(
					"web_analytics",
					() => cleanupExpiredWebAnalytics(DELETE_BATCH_SIZE),
					MAX_WEB_ANALYTICS_ROWS,
				),
		],
		["email_inbound", () => cleanupEmailInbound(organizationIds)],
		["email_inbound.s3_key", () => expireEmailInboundObjects(organizationIds)],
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
