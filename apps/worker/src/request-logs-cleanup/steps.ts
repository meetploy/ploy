import { CURSOR_NAME } from "@/jobs/analytics-aggregator.js";
import { deleteLogRows } from "@/jobs/log-retention.js";

import { deleteDeadLetterLogs, oldestWaitingLogTime } from "@meetploy/cache";
import { db, sql, tables, withStatementTimeout } from "@meetploy/db";
import { isFullHourSql } from "@meetploy/db/anonymous-rows";

import type {
	Column,
	RequestLogsCleanupPosition,
	SQL,
	Table,
} from "@meetploy/db";

/** Rows per statement. */
export const CLEANUP_BATCH_SIZE = 2000;
/** Request log rows of another project that one statement looks at. */
const READ_BATCH_SIZE = 5000;
/** Each deleted person makes the database look for its aliases and links. */
const PERSON_BATCH_SIZE = 200;
const STATEMENT_TIMEOUT_MS = 30_000;
/** A send that took longer was interrupted. */
const SEND_MS = 3_600_000;

export interface CleanupScope {
	projectId: string;
	organizationId: string;
	/** From when on every request followed the setting. */
	settledAt: Date;
	/** Set if request logs are on again: later rows stay. */
	before: Date | null;
}

export interface StepResult {
	/** Rows deleted or cleaned. */
	rows: number;
	/** `waiting` is tried again in a minute, `more` right away. */
	state: "done" | "more" | "waiting";
	/** Where `more` goes on, for a step that needs it. */
	position?: RequestLogsCleanupPosition | null;
}

export interface CleanupStep {
	name: string;
	run: (
		scope: CleanupScope,
		position: RequestLogsCleanupPosition | null,
	) => Promise<StepResult>;
}

type Tx = Parameters<Parameters<typeof withStatementTimeout>[1]>[0];

async function batch(
	run: (tx: Tx) => Promise<number>,
	size = CLEANUP_BATCH_SIZE,
): Promise<StepResult> {
	const rows = await withStatementTimeout(STATEMENT_TIMEOUT_MS, run);
	return { rows, state: rows < size ? "done" : "more" };
}

/** Whether a row is from before request logs were turned on again. */
function isOld(scope: CleanupScope, column: Column): SQL {
	return scope.before
		? sql`${column} < ${sql.param(scope.before, column)}::timestamp`
		: sql`true`;
}

const ofProject = (scope: CleanupScope, deploymentId: Column) =>
	sql`exists (
		select 1 from ${tables.deployment}
		where ${tables.deployment.id} = ${deploymentId}
			and ${tables.deployment.projectId} = ${scope.projectId}
	)`;

const hour = (column: Column) => sql`date_trunc('hour', ${column})`;
const randomId = sql`gen_random_uuid()::text`;

/** Deletes a batch of the rows of each deployment, by its index. */
async function deleteOfDeployments(
	scope: CleanupScope,
	table: Table,
	deploymentId: Column,
	time: Column,
): Promise<StepResult> {
	return await batch(async (tx) => {
		const result = await tx.execute(sql`
			delete from ${table} where ${table}.ctid = any(array(
				select old.row_id
				from ${tables.deployment}
				cross join lateral (
					select ${table}.ctid as row_id from ${table}
					where ${deploymentId} = ${tables.deployment.id}
						and ${isOld(scope, time)}
					limit ${CLEANUP_BATCH_SIZE}
				) old
				where ${tables.deployment.projectId} = ${scope.projectId}
				limit ${CLEANUP_BATCH_SIZE}
			))`);
		return result.rowCount ?? 0;
	});
}

/** Deletes a batch from each table. They only belong to analytics. */
async function deleteOfProject(
	scope: CleanupScope,
	projectTables: { table: Table; projectId: Column; size?: number }[],
): Promise<StepResult> {
	let rows = 0;
	let state: StepResult["state"] = "done";
	for (const { table, projectId, size = CLEANUP_BATCH_SIZE } of projectTables) {
		const result = await batch(async (tx) => {
			const deleted = await tx.execute(sql`
				delete from ${table} where ${table}.ctid = any(array(
					select ${table}.ctid from ${table}
					where ${projectId} = ${scope.projectId}
					limit ${size}
				))`);
			return deleted.rowCount ?? 0;
		}, size);
		rows += result.rows;
		state = result.state === "more" ? "more" : state;
	}
	return { rows, state };
}

/**
 * Whether everything from before the change is stored, billed and added to the
 * charts. Only then it may go: nothing new comes after it.
 */
async function isComplete(scope: CleanupScope): Promise<boolean> {
	const waitingSince = await oldestWaitingLogTime();
	if (waitingSince && waitingSince <= scope.settledAt) {
		return false;
	}
	const { analyticsCursor, liveLog, requestLog } = tables;
	const open = [
		{
			table: requestLog,
			cursor: analyticsCursor.lastRequestLogAt,
			isFromBefore: sql`true`,
		},
		{
			table: liveLog,
			cursor: analyticsCursor.lastLiveLogAt,
			// Lines from after the change have a number. A project that writes all
			// the time always has some that are not billed.
			isFromBefore: sql`${liveLog.sequence} is null`,
		},
	].flatMap(({ table, cursor, isFromBefore }) => [
		sql`exists (
			select 1 from ${table}
			where ${table.billedAt} is null
				and ${isFromBefore}
				and ${isOld(scope, table.timestamp)}
				and ${ofProject(scope, table.deploymentId)}
		)`,
		// Of any project: those that this one called are changed as well.
		sql`exists (
			select 1 from ${table}
			where ${table.processedAt} > (
					select ${cursor} from ${analyticsCursor}
					where ${analyticsCursor.name} = ${CURSOR_NAME}
				)
				and ${table.timestamp} < ${sql.param(scope.settledAt, table.timestamp)}::timestamp
		)`,
	]);
	const result = await withStatementTimeout(STATEMENT_TIMEOUT_MS, (tx) =>
		tx.execute<{ open: boolean }>(
			sql`select ${sql.join(open, sql` or `)} as "open"`,
		),
	);
	return !result.rows[0].open;
}

async function deleteDeadLetters(scope: CleanupScope): Promise<StepResult> {
	const deployments = await db.query.deployment.findMany({
		where: { projectId: { eq: scope.projectId } },
		columns: { id: true },
	});
	const rows = await deleteDeadLetterLogs(
		new Set(deployments.map(({ id }) => id)),
	);
	return { rows, state: "done" };
}

async function deleteRequestLogs(scope: CleanupScope): Promise<StepResult> {
	const { deployment, requestLog } = tables;
	return await batch((tx) =>
		deleteLogRows(
			tx,
			requestLog,
			sql`(
				select old.id from ${deployment}
				cross join lateral (
					select ${requestLog.id} from ${requestLog}
					where ${requestLog.deploymentId} = ${deployment.id}
						and ${requestLog.billedAt} is not null
						and ${isOld(scope, requestLog.timestamp)}
					limit ${CLEANUP_BATCH_SIZE}
				) old
				where ${deployment.projectId} = ${scope.projectId}
				limit ${CLEANUP_BATCH_SIZE}
			)`,
		),
	);
}

/**
 * Goes through the rows of each deployment that `deployments` selects, from
 * the newest to the oldest. `clean` cleans the rows from `since` up to `until`.
 */
async function walk(
	scope: CleanupScope,
	position: RequestLogsCleanupPosition | null,
	options: {
		table: typeof tables.requestLog | typeof tables.liveLog;
		deployments: SQL;
		/** Rows between `since` and `until`. */
		size: number;
		clean: (tx: Tx, rows: SQL, deploymentId: string) => Promise<number>;
	},
): Promise<StepResult> {
	const { table, size } = options;
	return await withStatementTimeout(STATEMENT_TIMEOUT_MS, async (tx) => {
		const next = await tx.execute<{ id: string }>(sql`
			select ${tables.deployment.id} from ${tables.deployment}
			inner join ${tables.project}
				on ${tables.project.id} = ${tables.deployment.projectId}
			where ${options.deployments}
				and ${tables.deployment.id} >= ${position?.deploymentId ?? ""}
			order by ${tables.deployment.id}
			limit 2`);
		if (next.rows.length === 0) {
			return { rows: 0, state: "done" };
		}
		const deploymentId = next.rows[0].id;
		const until =
			position?.deploymentId === deploymentId ? position.until : null;
		const older = sql`${table.deploymentId} = ${deploymentId}
			and ${isOld(scope, table.timestamp)}
			and ${until === null ? sql`true` : sql`${table.timestamp} < ${until}::timestamp`}`;
		// As text: a Date would lose the microseconds.
		const page = await tx.execute<{ since: string }>(sql`
			select ${table.timestamp}::text as since from ${table}
			where ${older}
			order by ${table.timestamp} desc
			offset ${size - 1} limit 1`);
		const since = page.rows.length > 0 ? page.rows[0].since : null;
		const rows = await options.clean(
			tx,
			sql`${older}
				and ${since === null ? sql`true` : sql`${table.timestamp} >= ${since}::timestamp`}`,
			deploymentId,
		);
		if (since !== null) {
			return { rows, state: "more", position: { deploymentId, until: since } };
		}
		return next.rows.length > 1
			? {
					rows,
					state: "more",
					position: { deploymentId: next.rows[1].id, until: null },
				}
			: { rows, state: "done" };
	});
}

/**
 * Requests that this project sent to others through a service binding, as they
 * are stored for a caller whose request logs are off. The rows belong to the
 * projects it called, and stay. So do their numbers of visitors, but without
 * the hashes that tell a visitor who comes back within the hour.
 */
async function forgetCaller(
	scope: CleanupScope,
	position: RequestLogsCleanupPosition | null,
): Promise<StepResult> {
	const { analyticsBreakdown, analyticsVisitor, liveLog, requestLog } = tables;
	return await walk(scope, position, {
		table: requestLog,
		size: READ_BATCH_SIZE,
		// A binding only reaches projects of the same organization.
		deployments: sql`${tables.project.organizationId} = ${scope.organizationId}
			and ${tables.project.id} <> ${scope.projectId}`,
		clean: async (tx, rows) => {
			const result = await tx.execute<{ count: number }>(sql`
				with old as materialized (
					select ${requestLog.id}, ${requestLog.deploymentId},
						${hour(requestLog.timestamp)} as period_start,
						${requestLog.origin}, ${requestLog.traceId}, ${requestLog.visitorHash}
					from ${requestLog}
					where ${rows}
						and ${requestLog.callerDeploymentId} is not null
						and ${ofProject(scope, requestLog.callerDeploymentId)}
				), requests as (
					update ${requestLog} set
						caller_deployment_id = null,
						client_ip = null,
						headers = '{}',
						origin = null,
						trace_id = null,
						visitor_hash = null
					from old where ${requestLog.id} = old.id
				), lines as (
					update ${liveLog} set
						trace_id = null,
						metadata = case when jsonb_typeof(${liveLog.metadata}) = 'object'
							then ${liveLog.metadata} - 'headers' end
					from (select distinct deployment_id, trace_id from old) trace
					where ${liveLog.traceId} = trace.trace_id
						and ${liveLog.deploymentId} = trace.deployment_id
				), visitors as (
					delete from ${analyticsVisitor}
					using (select distinct deployment_id, period_start, visitor_hash from old) visitor
					where ${analyticsVisitor.deploymentId} = visitor.deployment_id
						and ${analyticsVisitor.periodStart} = visitor.period_start
						and ${analyticsVisitor.visitorHash} = visitor.visitor_hash
				), origins as (
					select deployment_id, period_start, origin, count(*)::int as count
					from old where origin is not null and origin <> 'direct'
					group by deployment_id, period_start, origin
				), fewer as (
					update ${analyticsBreakdown}
					set count = ${analyticsBreakdown.count} - origins.count
					from origins
					where ${ofOrigin(analyticsBreakdown)}
						and ${analyticsBreakdown.count} > origins.count
				), none as (
					delete from ${analyticsBreakdown} using origins
					where ${ofOrigin(analyticsBreakdown)}
						and ${analyticsBreakdown.count} <= origins.count
				), direct as (
					insert into ${analyticsBreakdown} (deployment_id, period_start, dimension, key, count)
					select deployment_id, period_start, 'origin', 'direct', sum(count)::int
					from origins group by deployment_id, period_start
					on conflict (deployment_id, period_start, dimension, key)
					do update set count = ${analyticsBreakdown.count} + excluded.count
				)
				select count(*)::int as count from old`);
			return result.rows[0].count;
		},
	});
}

const ofOrigin = (breakdown: typeof tables.analyticsBreakdown) =>
	sql`${breakdown.deploymentId} = origins.deployment_id
		and ${breakdown.periodStart} = origins.period_start
		and ${breakdown.dimension} = 'origin'
		and ${breakdown.key} = origins.origin`;

/** What `metadata` of a line says about its request or run. */
const REQUEST_METADATA = [
	"headers",
	"requestId",
	"tenantId",
	"taskId",
	"grantId",
	"attribution",
	"attributionDropped",
	"workflowExecutionId",
	"queueMessageId",
	"cronExecutionId",
];
/** In a line of the handler, as it stands in the text of the JSON. */
const REQUEST_ID_TEXT = String.raw`\\"request_id\\":\\"[^"\\]*\\",?`;

/**
 * Console lines stay, as if they had been stored with request logs off. Their
 * order is kept by a `sequence`: older lines get lower ones, below those of
 * all lines that came after the change.
 */
async function cleanConsoleLines(
	scope: CleanupScope,
	position: RequestLogsCleanupPosition | null,
): Promise<StepResult> {
	const { liveLog, liveLogSequence } = tables;
	return await walk(scope, position, {
		table: liveLog,
		size: CLEANUP_BATCH_SIZE,
		deployments: sql`${tables.deployment.projectId} = ${scope.projectId}`,
		clean: async (tx, rows, deploymentId) => {
			const lines = await tx.execute<{ id: string }>(sql`
				select ${liveLog.id} from ${liveLog}
				where ${rows} and ${liveLog.sequence} is null
					-- Billing marks the lines it read by their id.
					and ${liveLog.billedAt} is not null
				order by ${liveLog.timestamp} desc, ${liveLog.id} desc`);
			const count = lines.rows.length;
			if (count === 0) {
				return 0;
			}
			const [{ first }] = await tx
				.insert(liveLogSequence)
				.values({ deploymentId, last: 0, first: -count })
				.onConflictDoUpdate({
					target: liveLogSequence.deploymentId,
					set: { first: sql`${liveLogSequence.first} - ${count}` },
				})
				.returning({ first: liveLogSequence.first });
			await tx.execute(sql`
				update ${liveLog} set
					id = ${randomId},
					sequence = ${first}::bigint + ${count} - line.place,
					request_url = '',
					trace_id = null,
					processed_at = null,
					created_at = ${hour(liveLog.createdAt)},
					"timestamp" = ${hour(liveLog.timestamp)},
					billed_at = ${hour(liveLog.billedAt)},
					message = case when ${liveLog.metadata}->>'source' = 'dispatcher'
						then regexp_replace(${liveLog.message}::text, ${REQUEST_ID_TEXT}, '', 'g')::jsonb
						else ${liveLog.message} end,
					metadata = case when jsonb_typeof(${liveLog.metadata}) = 'object'
						then ${liveLog.metadata} - ${sql.param(REQUEST_METADATA)}::text[]
							#- '{workflow,workflowExecutionId}' #- '{workflowStep,workflowExecutionId}'
						end
				from unnest(${sql.param(lines.rows.map(({ id }) => id))}::text[])
					with ordinality as line(id, place)
				where ${liveLog.id} = line.id`);
			return count;
		},
	});
}

async function deleteDiagnostics(scope: CleanupScope): Promise<StepResult> {
	const { requestDiagnostic, requestDiagnosticEvent } = tables;
	return await batch(async (tx) => {
		const deleted = await tx.execute<{ request_id: string }>(sql`
			delete from ${requestDiagnostic}
			where ${requestDiagnostic.requestId} = any(array(
				select ${requestDiagnostic.requestId} from ${requestDiagnostic}
				where ${requestDiagnostic.projectId} = ${scope.projectId}
					and ${isOld(scope, requestDiagnostic.timestamp)}
				limit ${CLEANUP_BATCH_SIZE}
			))
			returning request_id`);
		await tx.execute(sql`
			delete from ${requestDiagnosticEvent}
			where ${requestDiagnosticEvent.requestId} = any(${sql.param(
				deleted.rows.map((row) => row.request_id),
			)}::text[])`);
		return deleted.rows.length;
	});
}

/**
 * The hourly sums stay. When one was last added to tells when the last request
 * of that hour was, and its id contains the time of the first one.
 */
async function cleanHourlySums(scope: CleanupScope): Promise<StepResult> {
	const { projectAnalyticsHourly: sums } = tables;
	return await batch(async (tx) => {
		const result = await tx.execute(sql`
			update ${sums} set
				id = ${randomId},
				created_at = ${hour(sums.createdAt)},
				updated_at = ${hour(sums.updatedAt)},
				processed_at = ${hour(sums.processedAt)}
			where ${sums}.ctid = any(array(
				select ${sums}.ctid from ${sums}
				where ${sums.projectId} = ${scope.projectId}
					and ${isOld(scope, sums.periodStart)}
					and not (${isFullHourSql(sums.createdAt)}
						and ${isFullHourSql(sums.updatedAt)}
						and coalesce(${isFullHourSql(sums.processedAt)}, true))
				limit ${CLEANUP_BATCH_SIZE}
			))`);
		return result.rowCount ?? 0;
	});
}

/**
 * Issues stay without the path and the trace of the request that showed them
 * first. An alert points to its issue, so both change in one statement.
 */
async function cleanIssues(scope: CleanupScope): Promise<StepResult> {
	const { projectErrorAlert: alert, projectErrorIssue: issue } = tables;
	return await batch(async (tx) => {
		const result = await tx.execute<{ count: number }>(sql`
			with old as materialized (
				select ${issue.id} as id, ${randomId} as new_id from ${issue}
				where ${issue.projectId} = ${scope.projectId}
					and ${isOld(scope, issue.createdAt)}
					-- The deploys of a project are not about its requests.
					and ${issue.source} <> 'deploy'
					and not (${isFullHourSql(issue.createdAt)}
						and ${isFullHourSql(issue.firstSeenAt)}
						and ${isFullHourSql(issue.lastSeenAt)}
						and ${issue.path} is null
						and ${issue.traceId} is null)
				limit ${CLEANUP_BATCH_SIZE}
			), alerts as (
				update ${alert} set issue_id = old.new_id
				from old where ${alert.issueId} = old.id
			), cleaned as (
				update ${issue} set
					id = old.new_id,
					created_at = ${hour(issue.createdAt)},
					first_seen_at = ${hour(issue.firstSeenAt)},
					last_seen_at = ${hour(issue.lastSeenAt)},
					path = null,
					trace_id = null
				from old where ${issue.id} = old.id
				returning 1
			)
			select count(*)::int as count from cleaned`);
		return result.rows[0].count;
	});
}

/** Alerts of later errors keep their times: the last one waits up to a day. */
async function cleanAlerts(scope: CleanupScope): Promise<StepResult> {
	const {
		projectAlertChannel: channel,
		projectAlertUsage: usage,
		projectErrorAlert: alert,
	} = tables;
	const isEarly = (column: Column) =>
		sql`${column} < ${sql.param(scope.settledAt, column)}::timestamp
			and not ${isFullHourSql(column)}`;
	const isBeingSent = sql`(${alert.status} = 'sending' and ${alert.claimedAt}
		> ${sql.param(new Date(Date.now() - SEND_MS), alert.claimedAt)}::timestamp)`;
	const { rows, open } = await withStatementTimeout(
		STATEMENT_TIMEOUT_MS,
		async (tx) => {
			const cleaned = await tx.execute(sql`
				update ${alert} set
					id = ${randomId},
					created_at = ${hour(alert.createdAt)},
					updated_at = ${hour(alert.updatedAt)},
					next_attempt_at = ${hour(alert.nextAttemptAt)},
					claimed_at = ${hour(alert.claimedAt)},
					sent_at = ${hour(alert.sentAt)}
				where ${alert.projectId} = ${scope.projectId}
					and not coalesce(${isBeingSent}, false)
					and ${isEarly(alert.createdAt)}`);
			const ofChannel = sql`(
				select ${channel.id} from ${channel}
				where ${channel.projectId} = ${scope.projectId}
			)`;
			await tx.execute(sql`
				update ${channel} set last_notified_at = ${hour(channel.lastNotifiedAt)}
				where ${channel.projectId} = ${scope.projectId}
					and ${isEarly(channel.lastNotifiedAt)}`);
			await tx.execute(sql`
				update ${usage} set updated_at = ${hour(usage.updatedAt)}
				where ${usage.channelId} in ${ofChannel}
					and ${isEarly(usage.updatedAt)}`);
			const waiting = await tx.execute(sql`
				select 1 from ${alert}
				where ${alert.projectId} = ${scope.projectId}
					and ${isEarly(alert.createdAt)}
				limit 1`);
			return { rows: cleaned.rowCount ?? 0, open: waiting.rows.length > 0 };
		},
	);
	return { rows, state: open ? "waiting" : "done" };
}

/**
 * In this order, and each until nothing is left. Every one can be repeated, so
 * it does not matter where the worker stops.
 */
export const CLEANUP_STEPS: CleanupStep[] = [
	{
		name: "billing",
		run: async (scope) => ({
			rows: 0,
			state: (await isComplete(scope)) ? "done" : "waiting",
		}),
	},
	{ name: "dead-letters", run: deleteDeadLetters },
	{ name: "request-logs", run: deleteRequestLogs },
	{ name: "called-projects", run: forgetCaller },
	{ name: "diagnostics", run: deleteDiagnostics },
	{ name: "console-lines", run: cleanConsoleLines },
	{ name: "hourly-sums", run: cleanHourlySums },
	{
		name: "visitors",
		run: async (scope) =>
			await deleteOfDeployments(
				scope,
				tables.analyticsVisitor,
				tables.analyticsVisitor.deploymentId,
				tables.analyticsVisitor.periodStart,
			),
	},
	{
		name: "paths",
		run: async (scope) =>
			await deleteOfDeployments(
				scope,
				tables.analyticsBreakdown,
				tables.analyticsBreakdown.deploymentId,
				tables.analyticsBreakdown.periodStart,
			),
	},
	{
		// No analytics can be turned on before this is finished.
		name: "analytics",
		run: async (scope) =>
			await deleteOfProject(
				scope,
				[
					{ table: tables.webAnalyticsEvent },
					{ table: tables.webAnalyticsSession },
					{ table: tables.analyticsWebLink },
					{ table: tables.analyticsRequestLink },
					{ table: tables.productAnalyticsAlias },
					{ table: tables.productAnalyticsPerson, size: PERSON_BATCH_SIZE },
					{ table: tables.productAnalyticsEvent },
					{ table: tables.productAnalyticsDeletedEvent },
				].map((entry) => ({ ...entry, projectId: entry.table.projectId })),
			),
	},
	{ name: "issues", run: cleanIssues },
	{ name: "alerts", run: cleanAlerts },
];
