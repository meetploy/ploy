import { setTimeout as delay } from "node:timers/promises";

import { DIAGNOSTIC_SNAPSHOT_KEY } from "@/diagnostics.js";

import { redisClient } from "@meetploy/cache";
import { db, sql, withStatementTimeout } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	LOG_RETENTION_DAYS_MIN,
	PLAN_LOG_RETENTION_DAYS,
} from "@meetploy/shared";

/** Rows deleted per statement, matching the log-retention batch size. */
const RETENTION_BATCH_SIZE = 2000;
/** Max batches per run; the hourly schedule drains any backlog. */
const RETENTION_BATCHES = 25;
/** Per-statement timeout so a slow delete fails fast. */
const RETENTION_TIMEOUT_MS = 10_000;
/** Links one statement of the orphan sweep looks at. */
const SWEEP_PAGE_SIZE = 500;
/** Pages per hourly run: 144k links a day. */
const SWEEP_PAGES_PER_RUN = 12;
/** Pause between sweep pages to leave room for foreground queries. */
const SWEEP_PAUSE_MS = 50;
/**
 * Where the orphan sweep resumes. The sweep pages through the primary key, so
 * the cursor is the last request_id it looked at.
 */
export const CORRELATION_CURSOR_KEY =
	"worker:diagnostic-retention:correlation-cursor";

export async function processDiagnosticAggregation(): Promise<void> {
	if (process.env.PLOY_DIAGNOSTICS_ENABLED !== "true") {
		return;
	}
	// The existing job lock serializes replicas; the shared timestamp prevents
	// another replica recomputing the same window immediately after release.
	const previous = await redisClient.get(DIAGNOSTIC_SNAPSHOT_KEY);
	const previousTimestamp = previous?.match(
		/^ploy_diagnostic_snapshot_timestamp_seconds ([0-9.]+)$/m,
	)?.[1];
	if (previousTimestamp && Date.now() / 1000 - Number(previousTimestamp) < 60) {
		return;
	}
	const lines = [
		...[
			"snapshot_timestamp_seconds",
			"requests",
			"requests_total_window",
			"missing_evidence",
			"ingestion_watermark_seconds",
			"service_errors",
			"service_error_duration_ms",
			"ingestion_delay_seconds",
			"dead_letters",
		].map((name) => `# TYPE ploy_diagnostic_${name} gauge`),
		`ploy_diagnostic_snapshot_timestamp_seconds ${Date.now() / 1000}`,
	];
	await withStatementTimeout(10000, async (tx) => {
		await tx.execute(
			sql`set transaction isolation level repeatable read read only`,
		);
		for (const minutes of [5, 60]) {
			const result = await tx.execute<{
				category: string;
				source: string;
				confidence: string;
				status: string;
				stream: string;
				count: string;
			}>(sql`
				select attribution->>'category' as category, attribution->>'responseSource' as source,
				attribution->>'confidence' as confidence, attribution->>'streamState' as stream,
				case when status_code >= 500 then '5xx' when status_code > 0 then 'other' else 'unknown' end as status,
				count(*)::text as count from request_diagnostic
				where edge_observed and timestamp > now() - ${minutes} * interval '1 minute'
				group by 1,2,3,4,5`);
			for (const row of result.rows) {
				lines.push(
					`ploy_diagnostic_requests{window="${minutes}m",category=${JSON.stringify(row.category)},response_source=${JSON.stringify(row.source)},confidence=${JSON.stringify(row.confidence)},status_class=${JSON.stringify(row.status)},stream_state=${JSON.stringify(row.stream)}} ${row.count}`,
				);
			}
			const totals = await tx.execute<{
				total: string;
				missing: string;
				watermark: string | null;
			}>(
				sql`select count(*)::text as total, count(*) filter (where (attribution->>'missingEvidence')::boolean)::text as missing, extract(epoch from max(timestamp))::text as watermark from request_diagnostic where edge_observed and timestamp > now() - ${minutes} * interval '1 minute'`,
			);
			lines.push(
				`ploy_diagnostic_requests_total_window{window="${minutes}m"} ${totals.rows[0].total}`,
			);
			lines.push(
				`ploy_diagnostic_missing_evidence{window="${minutes}m"} ${totals.rows[0].missing}`,
			);
			if (minutes === 60 && totals.rows[0].watermark) {
				lines.push(
					`ploy_diagnostic_ingestion_watermark_seconds ${totals.rows[0].watermark}`,
				);
			}
			const dependencies = await tx.execute<{
				service: string;
				code: string;
				count: string;
				duration: string;
			}>(
				sql`select event->>'service' as service, event->>'code' as code, count(*)::text as count, coalesce(sum((event->>'durationMs')::numeric),0)::text as duration from request_diagnostic_event where created_at > now() - ${minutes} * interval '1 minute' and event->>'kind' = 'dependency_failure' and event->>'service' <> 'handler' group by 1,2`,
			);
			for (const row of dependencies.rows) {
				const labels = `window="${minutes}m",service=${JSON.stringify(row.service)},code=${JSON.stringify(row.code)}`;
				lines.push(
					`ploy_diagnostic_service_errors{${labels}} ${row.count}`,
					`ploy_diagnostic_service_error_duration_ms{${labels}} ${row.duration}`,
				);
			}
		}
		const delay = await tx.execute<{ seconds: string | null }>(
			sql`select max(greatest(0, extract(epoch from (created_at - (event->>'timestamp')::timestamptz))))::text as seconds from request_diagnostic_event where created_at > now() - interval '5 minutes'`,
		);
		if (delay.rows[0]?.seconds !== null) {
			lines.push(
				`ploy_diagnostic_ingestion_delay_seconds ${delay.rows[0].seconds}`,
			);
		}
		const dead = await tx.execute<{ count: string }>(
			sql`select count(*)::text as count from diagnostic_dead_letter`,
		);
		lines.push(`ploy_diagnostic_dead_letters ${dead.rows[0].count}`);
	});
	await redisClient.set(
		DIAGNOSTIC_SNAPSHOT_KEY,
		`${lines.join("\n")}\n`,
		"EX",
		300,
	);
}

export async function processDiagnosticRetention(): Promise<void> {
	const failures: unknown[] = [];
	// Kept separate from the diagnostic deletes below: a failing sweep must not
	// stop request_diagnostic and diagnostic_dead_letter from being cleaned up.
	try {
		await sweepOrphanedCorrelations();
	} catch (error) {
		logger.warn("Correlation sweep failed", { error });
		failures.push(error);
	}
	try {
		await cleanupExpiredDiagnostics();
	} catch (error) {
		logger.warn("Diagnostic retention failed", { error });
		failures.push(error);
	}
	if (failures.length) {
		throw new AggregateError(failures, "Diagnostic retention steps failed");
	}
}

/**
 * The organization's log retention in days, for the `o` alias: its override,
 * else its plan's default. Mirrors `resolveLogRetentionDays`.
 */
const organizationRetentionDays = sql`coalesce(o.log_retention_days, case o.plan ${sql.join(
	Object.entries(PLAN_LOG_RETENTION_DAYS).map(
		([plan, days]) => sql`when ${plan}::organization_plan then ${days}::int`,
	),
	sql` `,
)} else ${PLAN_LOG_RETENTION_DAYS.free}::int end)`;

async function cleanupExpiredDiagnostics(): Promise<void> {
	for (let batch = 0; batch < RETENTION_BATCHES; batch++) {
		const count = await withStatementTimeout(
			RETENTION_TIMEOUT_MS,
			async (tx) => {
				const removed = await tx.execute<{
					request_id: string;
				}>(sql`with expired as materialized (
				select d.request_id from request_diagnostic d left join organization o on o.id = d.organization_id left join project p on p.id = d.project_id
				where (d.project_id is not null and (p.id is null or p.status = 'deleted')) or (d.organization_id is not null and (o.id is null or o.status = 'deleted'))
				or (d.timestamp < now() - interval '24 hours' and (not d.failed or d.project_id is null))
				or (d.timestamp < now() - ${LOG_RETENTION_DAYS_MIN} * interval '1 day' and d.timestamp < now() - ${organizationRetentionDays} * interval '1 day') limit ${RETENTION_BATCH_SIZE}
			) delete from request_diagnostic where request_id in (select request_id from expired where pg_try_advisory_xact_lock(hashtextextended(request_id, 0))) returning request_id`);
				if (removed.rows.length) {
					await tx.execute(
						sql`delete from request_diagnostic_event where request_id = any(array[${sql.join(
							removed.rows.map((row) => sql`${row.request_id}`),
							sql`, `,
						)}]::text[])`,
					);
				}
				await tx.execute(
					sql`delete from diagnostic_dead_letter where id in (select id from diagnostic_dead_letter where created_at < now() - interval '7 days' limit ${RETENTION_BATCH_SIZE})`,
				);
				return removed.rows.length;
			},
		);
		if (count < RETENTION_BATCH_SIZE) {
			break;
		}
	}
}

/** The longest any organization keeps its request logs, in days. */
async function longestLogRetentionDays(): Promise<number> {
	const longestOverride = await db.query.organization.findFirst({
		columns: { logRetentionDays: true },
		where: { logRetentionDays: { isNotNull: true } },
		orderBy: { logRetentionDays: "desc" },
	});
	return Math.max(
		...Object.values(PLAN_LOG_RETENTION_DAYS),
		longestOverride?.logRetentionDays ?? 0,
	);
}

/**
 * Backstop sweep for correlation links whose request_log row is gone.
 *
 * A link is written with its log row and deleted with it, each time in one
 * transaction. It is only left behind if a retried stream entry meets the
 * deletion of its own log, or if a log is deleted by hand. Such a link has no
 * reader: the request log page joins it to the log.
 *
 * So the sweep doesn't look for orphans among links whose log may still be
 * kept, which would cost a random read in request_log each. It takes the links
 * that are older than the longest retention, and looks up only those: their
 * log is normally gone together with them, but may still be there if log
 * retention is behind or switched off. An orphan therefore stays until then.
 *
 * It pages through the primary key from a stored cursor, so a statement is one
 * bounded index scan, and a run goes on where the last one ended.
 */
async function sweepOrphanedCorrelations(): Promise<void> {
	const retentionDays = await longestLogRetentionDays();
	let cursor = (await redisClient.get(CORRELATION_CURSOR_KEY)) ?? "";
	let swept = 0;
	for (let page = 0; page < SWEEP_PAGES_PER_RUN; page++) {
		if (page > 0) {
			await delay(SWEEP_PAUSE_MS);
		}
		const { links, orphans } = await withStatementTimeout(
			RETENTION_TIMEOUT_MS,
			async (tx) => await sweepCorrelationPage(tx, cursor, retentionDays),
		);
		swept += orphans;
		// At the end of the table the next run starts over, so that it sees the
		// links written behind the cursor.
		const last =
			links.length < SWEEP_PAGE_SIZE ? undefined : links.at(-1)?.request_id;
		cursor = last ?? "";
		await redisClient.set(CORRELATION_CURSOR_KEY, cursor);
		if (last === undefined) {
			break;
		}
	}
	if (swept) {
		logger.info("Swept orphaned request log correlations", { swept });
	}
}

async function sweepCorrelationPage(
	tx: Parameters<Parameters<typeof withStatementTimeout>[1]>[0],
	cursor: string,
	retentionDays: number,
): Promise<{ links: { request_id: string }[]; orphans: number }> {
	const { rows: links } = await tx.execute<{
		request_id: string;
		request_log_id: string;
		expired: boolean;
	}>(
		sql`select request_id, request_log_id, created_at < now() - ${retentionDays} * interval '1 day' as expired
			from request_log_correlation
			where request_id > ${cursor} order by request_id limit ${SWEEP_PAGE_SIZE}`,
	);
	const expired = links.filter((link) => link.expired);
	if (!expired.length) {
		return { links, orphans: 0 };
	}
	// Probing the ids this page holds keeps the existence check a bounded
	// primary-key lookup. An anti-join against request_log would let the
	// planner hash the whole log table for one page of links.
	const logIds = [...new Set(expired.map((link) => link.request_log_id))];
	const alive = await tx.execute<{ id: string }>(
		sql`select id from request_log where id = any(${sql.param(logIds)}::text[])`,
	);
	const live = new Set(alive.rows.map((row) => row.id));
	const orphans = expired
		.filter((link) => !live.has(link.request_log_id))
		.map((link) => link.request_id);
	if (orphans.length) {
		await tx.execute(
			sql`delete from request_log_correlation where request_id = any(${sql.param(orphans)}::text[])`,
		);
	}
	return { links, orphans: orphans.length };
}
