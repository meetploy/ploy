import {
	db,
	LiveLogLevel,
	requestFailureCauseSql,
	sql,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { REDACTED, redactAddress, redactOrigin } from "@meetploy/shared";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

const CURSOR_NAME = "analytics-hourly";

/**
 * Upper bound on how many freshly ingested rows a single run folds in. The
 * watermark only advances as far as the rows actually consumed, so a backlog
 * drains across consecutive runs rather than in one unbounded statement.
 */
const BATCH_SIZE = 20000;

/**
 * How far behind the current clock the watermark is allowed to advance.
 *
 * `processedAt` is evaluated when an ingest statement runs, but the row only
 * becomes visible when its transaction commits. Without this lag, a row stamped
 * at 10:00:00 that commits at 10:00:02 would be invisible to a run that read at
 * 10:00:01 and yet fall behind the watermark that run set — silently dropped.
 * Ingest batches are bounded by a 10s statement timeout, so a minute of slack is
 * comfortably more than any in-flight write needs.
 */
const WATERMARK_LAG_SECONDS = 60;

/**
 * Make sure the cursor row exists, seeded at the current time.
 *
 * Seeding at "now" rather than at the beginning of history matters: buckets
 * written by the previous full-recompute aggregator already contain the existing
 * rows, and this job *adds* to buckets, so starting from zero would count all
 * historical traffic a second time.
 */
async function ensureCursor(): Promise<void> {
	await db
		.insert(tables.analyticsCursor)
		.values({
			name: CURSOR_NAME,
			lastRequestLogAt: sql`now()`,
			lastLiveLogAt: sql`now()`,
		})
		.onConflictDoNothing();
}

/** The request log rows ingested since the watermark. */
const requestLogBatch = sql`
	from request_log as rl
	where rl.processed_at > coalesce(
			(select last_request_log_at from analytics_cursor where name = ${CURSOR_NAME}),
			'-infinity'::timestamp
		)
		and rl.processed_at <= (now() - make_interval(secs => ${WATERMARK_LAG_SECONDS}))::timestamp
	order by rl.processed_at
	limit ${BATCH_SIZE}
`;

/**
 * The stored form of each path and origin in the batch that can hold a
 * sensitive value, as one JSON object each: joining a single list filtered by
 * dimension makes Postgres expect one row and loop over the whole batch. New
 * rows are redacted before they are stored, older ones are not, and the
 * breakdown outlives the rows it was counted from.
 */
async function redactedAddresses(
	tx: Transaction,
): Promise<{ paths: string; origins: string }> {
	const result = await tx.execute<{
		dimension: "path" | "origin";
		address: string;
	}>(sql`
		with raw as (select rl.path, rl.origin ${requestLogBatch})
		select 'path' as dimension, path as address from raw where path ~ '[?#]'
		union
		select 'origin', origin from raw where origin ~ '[?#@]'
	`);
	const redacted = (
		dimension: "path" | "origin",
		redact: (address: string) => string,
	) =>
		JSON.stringify(
			Object.fromEntries(
				result.rows
					.filter((row) => row.dimension === dimension)
					.map(({ address }) => [address, redact(address)]),
			),
		);
	return {
		paths: redacted("path", redactAddress),
		origins: redacted("origin", redactOrigin),
	};
}

/**
 * Fold every request log row ingested since the watermark into its hourly
 * bucket, and advance the watermark — all in one statement.
 *
 * The watermark is an *ingest* timestamp (`processedAt`), not an event
 * timestamp. That distinction is what makes late arrivals safe: a row inserted
 * now carrying an old `timestamp` is still picked up here and folded into the
 * historical bucket its `timestamp` belongs to. It is also why the tail of each
 * hour is no longer lost — nothing is keyed to "the current hour" any more.
 *
 * Every counter is additive, so the upsert adds this batch's contribution to
 * whatever is already stored, and `maxWallTime`/`maxCpuTime` merge with `greatest`. Unique
 * visitors are made additive by recording each hash once in `analytics_visitor`
 * and counting only the rows actually inserted. Nothing rescans rows a previous
 * run already accounted for, which is what makes the cost proportional to new
 * traffic rather than to the size of the hour.
 *
 * The watermark is read and written entirely in SQL. Round-tripping it through a
 * JavaScript `Date` is not safe: `processed_at` is `timestamp without time
 * zone`, and node-postgres reads those as UTC but writes them back from the
 * process's local components, so on any non-UTC host the bound drifts by the
 * offset. Keeping it in SQL also makes the advance atomic with the upserts —
 * `raw` sees the pre-statement cursor value while `advance` writes the new one.
 */
async function aggregateRequestLogs(tx: Transaction): Promise<number> {
	const { paths, origins } = await redactedAddresses(tx);
	const result = await tx.execute(sql`
		with redacted_paths as (
			select key as address, value as redacted from json_each_text(${paths}::json)
		),
		redacted_origins as (
			select key as address, value as redacted from json_each_text(${origins}::json)
		),
		raw as (
			select
				rl.deployment_id,
				rl.processed_at,
				rl."timestamp",
				rl.status_code,
				rl.response_content_type,
				rl.origin,
				rl.path,
				rl.request_size,
				rl.response_size,
				rl.wall_time,
				rl.cpu_time,
				rl.is_browser,
				rl.visitor_hash,
				rl.outcome
			${requestLogBatch}
		),
		-- Computed from the unjoined set so that log rows whose deployment has
		-- been removed still advance the watermark instead of wedging it.
		bounds as (
			select max(processed_at) as max_processed_at, count(*)::int as row_count
			from raw
		),
		batch as (
			select
				d.project_id,
				r.deployment_id,
				date_trunc('hour', r."timestamp") as period_start,
				r.status_code,
				r.response_content_type,
				r.origin,
				r.path,
				r.request_size,
				r.response_size,
				r.wall_time,
				r.cpu_time,
				r.is_browser,
				r.visitor_hash,
				${requestFailureCauseSql(sql`r.outcome`, sql`r.status_code`)} as failure_cause
			from raw as r
			join deployment as d on d.id = r.deployment_id
		),
		inserted_visitors as (
			insert into analytics_visitor (deployment_id, period_start, visitor_hash)
			select distinct b.deployment_id, b.period_start, b.visitor_hash
			from batch as b
			where b.visitor_hash is not null and b.visitor_hash <> ''
			on conflict do nothing
			returning deployment_id, period_start
		),
		visitor_counts as (
			select deployment_id, period_start, count(*)::int as new_visitors
			from inserted_visitors
			group by deployment_id, period_start
		),
		totals as (
			select
				b.project_id,
				b.deployment_id,
				b.period_start,
				count(*)::int as total_requests,
				count(*) filter (
					where b.status_code between 200 and 299
						and b.response_content_type like '%text/html%'
						and b.is_browser
				)::int as pageviews,
				count(*) filter (where b.status_code >= 500)::int as request_errors,
				coalesce(sum(b.request_size), 0)::bigint as total_request_size,
				coalesce(sum(b.response_size), 0)::bigint as total_response_size,
				count(*) filter (where b.wall_time > 0 or b.cpu_time > 0)::int as timed_requests,
				coalesce(sum(b.wall_time), 0)::real as sum_wall_time,
				max(b.wall_time)::real as max_wall_time,
				coalesce(sum(b.cpu_time), 0)::real as sum_cpu_time,
				max(b.cpu_time)::real as max_cpu_time,
				count(b.failure_cause)::int as failed_requests,
				count(*) filter (where b.failure_cause = 'cpuLimit')::int as failed_cpu_limit,
				count(*) filter (where b.failure_cause = 'memoryLimit')::int as failed_memory_limit,
				count(*) filter (where b.failure_cause = 'exception')::int as failed_exception,
				count(*) filter (where b.failure_cause = 'timeout')::int as failed_timeout,
				count(*) filter (where b.failure_cause = 'application')::int as failed_application,
				count(*) filter (where b.failure_cause = 'platform')::int as failed_platform
			from batch as b
			group by b.project_id, b.deployment_id, b.period_start
		),
		upsert_hourly as (
			insert into project_analytics_hourly (
				id, period_start, project_id, deployment_id,
				total_requests, unique_visitors, pageviews,
				errors, request_errors, live_log_errors,
				total_request_size, total_response_size,
				timed_requests, sum_wall_time, max_wall_time,
				sum_cpu_time, max_cpu_time,
				failed_requests, failed_cpu_limit, failed_memory_limit,
				failed_exception, failed_timeout, failed_application,
				failed_platform, processed_at
			)
			select
				gen_random_uuid()::text,
				t.period_start, t.project_id, t.deployment_id,
				t.total_requests, coalesce(v.new_visitors, 0), t.pageviews,
				t.request_errors, t.request_errors, 0,
				t.total_request_size, t.total_response_size,
				t.timed_requests, t.sum_wall_time, t.max_wall_time,
				t.sum_cpu_time, t.max_cpu_time,
				t.failed_requests, t.failed_cpu_limit, t.failed_memory_limit,
				t.failed_exception, t.failed_timeout, t.failed_application,
				t.failed_platform, now()
			from totals as t
			left join visitor_counts as v
				on v.deployment_id = t.deployment_id and v.period_start = t.period_start
			on conflict (project_id, deployment_id, period_start) do update set
				total_requests = project_analytics_hourly.total_requests + excluded.total_requests,
				unique_visitors = project_analytics_hourly.unique_visitors + excluded.unique_visitors,
				pageviews = project_analytics_hourly.pageviews + excluded.pageviews,
				errors = project_analytics_hourly.errors + excluded.request_errors,
				request_errors = project_analytics_hourly.request_errors + excluded.request_errors,
				total_request_size = project_analytics_hourly.total_request_size + excluded.total_request_size,
				total_response_size = project_analytics_hourly.total_response_size + excluded.total_response_size,
				sum_wall_time = project_analytics_hourly.sum_wall_time + excluded.sum_wall_time,
				timed_requests = project_analytics_hourly.timed_requests + excluded.timed_requests,
				max_wall_time = greatest(project_analytics_hourly.max_wall_time, excluded.max_wall_time),
				sum_cpu_time = project_analytics_hourly.sum_cpu_time + excluded.sum_cpu_time,
				max_cpu_time = greatest(project_analytics_hourly.max_cpu_time, excluded.max_cpu_time),
				failed_requests = project_analytics_hourly.failed_requests + excluded.failed_requests,
				failed_cpu_limit = project_analytics_hourly.failed_cpu_limit + excluded.failed_cpu_limit,
				failed_memory_limit = project_analytics_hourly.failed_memory_limit + excluded.failed_memory_limit,
				failed_exception = project_analytics_hourly.failed_exception + excluded.failed_exception,
				failed_timeout = project_analytics_hourly.failed_timeout + excluded.failed_timeout,
				failed_application = project_analytics_hourly.failed_application + excluded.failed_application,
				failed_platform = project_analytics_hourly.failed_platform + excluded.failed_platform,
				processed_at = now(),
				updated_at = now()
			returning 1
		),
		breakdown_rows as (
			select b.deployment_id, b.period_start, 'content_type' as dimension, b.response_content_type as key
			from batch as b where b.response_content_type is not null
			union all
			select b.deployment_id, b.period_start, 'origin', case
					when b.origin ~ '[?#@]' then coalesce(o.redacted, ${REDACTED})
					else coalesce(b.origin, 'direct')
				end
			from batch as b
			left join redacted_origins as o on o.address = b.origin
			union all
			select b.deployment_id, b.period_start, 'path', case
					when b.path ~ '[?#]' then coalesce(p.redacted, regexp_replace(b.path, '[?#].*', '') || ${`?${REDACTED}`})
					else b.path
				end
			from batch as b
			left join redacted_paths as p on p.address = b.path
			where b.path <> ''
			union all
			select b.deployment_id, b.period_start, 'status_code', b.status_code::text
			from batch as b where b.status_code is not null
		),
		upsert_breakdowns as (
			insert into analytics_breakdown (deployment_id, period_start, dimension, key, count)
			select deployment_id, period_start, dimension, key, count(*)::int
			from breakdown_rows
			group by deployment_id, period_start, dimension, key
			on conflict (deployment_id, period_start, dimension, key) do update set
				count = analytics_breakdown.count + excluded.count
			returning 1
		),
		advance as (
			update analytics_cursor
			set last_request_log_at = case
					-- A short batch means the stream is drained up to the lag
					-- boundary, so the watermark can jump straight there. A full
					-- batch only advances as far as it actually consumed.
					when (select row_count from bounds) < ${BATCH_SIZE}
						then (now() - make_interval(secs => ${WATERMARK_LAG_SECONDS}))::timestamp
					else coalesce((select max_processed_at from bounds), last_request_log_at)
				end,
				updated_at = now()
			where name = ${CURSOR_NAME}
			returning 1
		)
		select (select row_count from bounds) as row_count
	`);

	const rows = result.rows as unknown as { row_count: number }[];

	return rows[0]?.row_count ?? 0;
}

/**
 * Fold error-level live logs ingested since their watermark into the same hourly
 * buckets. Tracked on a separate watermark because live logs and request logs
 * are ingested by independent stream processors.
 */
async function aggregateLiveLogErrors(): Promise<number> {
	const result = await db.execute(sql`
		with raw as (
			select ll.deployment_id, ll.processed_at, ll."timestamp", ll.level
			from live_log as ll
			where ll.processed_at > coalesce(
					(select last_live_log_at from analytics_cursor where name = ${CURSOR_NAME}),
					'-infinity'::timestamp
				)
				and ll.processed_at <= (now() - make_interval(secs => ${WATERMARK_LAG_SECONDS}))::timestamp
			order by ll.processed_at
			limit ${BATCH_SIZE}
		),
		bounds as (
			select max(processed_at) as max_processed_at, count(*)::int as row_count
			from raw
		),
		totals as (
			select
				d.project_id,
				r.deployment_id,
				date_trunc('hour', r."timestamp") as period_start,
				count(*)::int as live_log_errors
			from raw as r
			join deployment as d on d.id = r.deployment_id
			where r.level = ${LiveLogLevel.ERROR}
			group by d.project_id, r.deployment_id, date_trunc('hour', r."timestamp")
		),
		upsert_hourly as (
			insert into project_analytics_hourly (
				id, period_start, project_id, deployment_id, errors, live_log_errors, processed_at
			)
			select
				gen_random_uuid()::text,
				t.period_start, t.project_id, t.deployment_id,
				t.live_log_errors, t.live_log_errors, now()
			from totals as t
			on conflict (project_id, deployment_id, period_start) do update set
				errors = project_analytics_hourly.errors + excluded.live_log_errors,
				live_log_errors = project_analytics_hourly.live_log_errors + excluded.live_log_errors,
				processed_at = now(),
				updated_at = now()
			returning 1
		),
		advance as (
			update analytics_cursor
			set last_live_log_at = case
					when (select row_count from bounds) < ${BATCH_SIZE}
						then (now() - make_interval(secs => ${WATERMARK_LAG_SECONDS}))::timestamp
					else coalesce((select max_processed_at from bounds), last_live_log_at)
				end,
				updated_at = now()
			where name = ${CURSOR_NAME}
			returning 1
		)
		select (select row_count from bounds) as row_count
	`);

	const rows = result.rows as unknown as { row_count: number }[];

	return rows[0]?.row_count ?? 0;
}

/**
 * Aggregate analytics incrementally from the ingest watermark forward.
 *
 * Runs as a locked worker job so only one instance aggregates at a time. Each
 * pass writes in a single atomic statement, so a failure re-does its batch
 * rather than skipping it.
 */
export async function processAnalyticsAggregationJob(): Promise<void> {
	await ensureCursor();

	// `now()` is fixed within a transaction, so both statements see one batch.
	const requestRows = await db.transaction(aggregateRequestLogs);
	const liveLogRows = await aggregateLiveLogErrors();

	if (requestRows === 0 && liveLogRows === 0) {
		return;
	}

	logger.info("Completed incremental analytics aggregation", {
		requestRows,
		liveLogRows,
	});
}
