import { createClient } from "@clickhouse/client";

import { logger } from "@meetploy/logger";

type Nullable<T> = T | null | undefined;

export type BuildLogLevelValue = "info" | "error" | "warning";
export type LiveLogLevelValue =
	| "log"
	| "warn"
	| "error"
	| "info"
	| "debug"
	| "trace";

function toBuildLogLevelValue(level: string): BuildLogLevelValue {
	switch (level) {
		case "error":
		case "warning":
		case "info":
			return level;
		default:
			return "info";
	}
}

function toLiveLogLevelValue(level: string): LiveLogLevelValue {
	switch (level) {
		case "warn":
		case "error":
		case "info":
		case "debug":
		case "trace":
		case "log":
			return level;
		default:
			return "log";
	}
}

export interface BuildLogRecord {
	id: string;
	deploymentId: string;
	projectId: string | null;
	organizationId: string | null;
	createdAt: string;
	level: BuildLogLevelValue;
	message: unknown;
	command: string | null;
}

export interface LiveLogRecord {
	id: string;
	deploymentId: string;
	projectId: string | null;
	organizationId: string | null;
	requestUrl: string;
	level: LiveLogLevelValue;
	kind: string | null;
	message: unknown;
	metadata: unknown;
	timestamp: string;
	price: number | null;
	traceId: string | null;
	createdAt: string;
}

export interface RequestLogRecord {
	id: string;
	deploymentId: string;
	projectId: string | null;
	organizationId: string | null;
	method: string;
	path: string;
	url: string;
	headers: Record<string, string>;
	statusCode: number | null;
	clientIp: string | null;
	wallTime: number | null;
	cpuTime: number | null;
	outcome: string | null;
	timestamp: string;
	responseContentType: string | null;
	origin: string | null;
	requestSize: number | null;
	responseSize: number | null;
	visitorHash: string | null;
	traceId: string | null;
	price: number | null;
	createdAt: string;
}

export interface InternalUsageEventRecord {
	id: string;
	organizationId: string;
	projectId?: string | null;
	userId?: string | null;
	kind: string;
	model?: string | null;
	inputTokens?: number | null;
	outputTokens?: number | null;
	price?: number | null;
	metadata?: unknown;
	createdAt: string;
}

export interface DbUsageEventRecord {
	id: string;
	organizationId: string;
	databaseId: string;
	rowsRead: number;
	rowsWritten: number;
	price?: number | null;
	metadata?: unknown;
	queryHash?: string | null;
	queryText?: string | null;
	queryType?: string | null;
	queryPlan?: string | null;
	durationMs?: number | null;
	createdAt: string;
}

export interface QueueUsageEventRecord {
	id: string;
	organizationId: string;
	queueId: string;
	messageCount: number;
	price?: number | null;
	metadata?: unknown;
	createdAt: string;
}

export interface WorkflowUsageEventRecord {
	id: string;
	organizationId: string;
	workflowId: string;
	executionCount: number;
	stepCount: number;
	price?: number | null;
	metadata?: unknown;
	createdAt: string;
}

export interface TimeSeriesPoint {
	periodStart: string;
	totalRequests: number;
	uniqueVisitors: number;
	pageviews: number;
	errors: number;
	requestErrors: number;
	liveLogErrors: number;
	totalRequestSize: number;
	totalResponseSize: number;
	avgWallTime: number | null;
	maxWallTime: number | null;
}

export interface AnalyticsSummary {
	totalRequests: number;
	uniqueVisitors: number;
	pageviews: number;
	errors: number;
	requestErrors: number;
	liveLogErrors: number;
	totalRequestSize: number;
	totalResponseSize: number;
	avgWallTime: number | null;
	maxWallTime: number | null;
}

export interface QueryInsightsSummary {
	queryHash: string;
	queryText: string;
	queryType: string;
	totalCalls: number;
	totalDurationMs: number;
	avgDurationMs: number;
	maxDurationMs: number;
	totalRowsRead: number;
	totalRowsWritten: number;
}

export interface QueryPlanSample {
	id: string;
	createdAt: string;
	queryPlan: string;
	durationMs: number;
	rowsRead: number;
	rowsWritten: number;
}

const clickhouse = createClient({
	url: process.env.CLICKHOUSE_URL ?? "http://localhost:8123",
	username: process.env.CLICKHOUSE_USER ?? "default",
	password: process.env.CLICKHOUSE_PASSWORD ?? "",
	database: process.env.CLICKHOUSE_DATABASE ?? "default",
	clickhouse_settings: {
		async_insert: 1,
		wait_for_async_insert: 1,
	},
});

let schemaPromise: Promise<void> | null = null;

function escapeString(value: string): string {
	return value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
}

function toNullableString(value: Nullable<string>): string {
	return value && value.length > 0 ? `'${escapeString(value)}'` : "NULL";
}

function toCsvStringList(values: string[]): string {
	return values.map((value) => `'${escapeString(value)}'`).join(", ");
}

function parseJson<T>(value: Nullable<string>, fallback: T): T {
	if (!value) {
		return fallback;
	}

	try {
		return JSON.parse(value) as T;
	} catch (error) {
		logger.warn("Failed to parse ClickHouse JSON payload", {
			value,
			error: error instanceof Error ? error.message : String(error),
		});
		return fallback;
	}
}

async function command(query: string): Promise<void> {
	await clickhouse.command({ query });
}

async function queryJson<T>(query: string): Promise<T[]> {
	const resultSet = await clickhouse.query({
		query,
		format: "JSONEachRow",
	});
	return (await resultSet.json());
}

async function ensureSchema(): Promise<void> {
	if (!schemaPromise) {
		schemaPromise = (async () => {
			await command(`
				CREATE TABLE IF NOT EXISTS build_logs (
					id String,
					deployment_id String,
					project_id Nullable(String),
					organization_id Nullable(String),
					created_at DateTime64(3, 'UTC'),
					level LowCardinality(String),
					message_json String,
					command Nullable(String)
				)
				ENGINE = MergeTree
				ORDER BY (deployment_id, created_at, id)
			`);

			await command(`
				CREATE TABLE IF NOT EXISTS live_logs (
					id String,
					deployment_id String,
					project_id Nullable(String),
					organization_id Nullable(String),
					request_url String,
					level LowCardinality(String),
					kind LowCardinality(String),
					message_json String,
					metadata_json String,
					timestamp DateTime64(3, 'UTC'),
					price Nullable(Float64),
					trace_id Nullable(String),
					created_at DateTime64(3, 'UTC')
				)
				ENGINE = MergeTree
				ORDER BY (deployment_id, timestamp, id)
			`);

			await command(`
				CREATE TABLE IF NOT EXISTS request_logs (
					id String,
					deployment_id String,
					project_id Nullable(String),
					organization_id Nullable(String),
					method LowCardinality(String),
					path String,
					url String,
					headers_json String,
					status_code Nullable(Int32),
					client_ip Nullable(String),
					wall_time Nullable(Float64),
					cpu_time Nullable(Float64),
					outcome Nullable(String),
					timestamp DateTime64(3, 'UTC'),
					response_content_type Nullable(String),
					origin Nullable(String),
					request_size Nullable(Int64),
					response_size Nullable(Int64),
					visitor_hash Nullable(String),
					trace_id Nullable(String),
					price Nullable(Float64),
					created_at DateTime64(3, 'UTC')
				)
				ENGINE = MergeTree
				ORDER BY (deployment_id, timestamp, id)
			`);

			await command(`
				CREATE TABLE IF NOT EXISTS internal_usage_events (
					id String,
					organization_id String,
					project_id Nullable(String),
					user_id Nullable(String),
					kind LowCardinality(String),
					model Nullable(String),
					input_tokens Nullable(Int32),
					output_tokens Nullable(Int32),
					price Nullable(Float64),
					metadata_json String,
					created_at DateTime64(3, 'UTC')
				)
				ENGINE = MergeTree
				ORDER BY (organization_id, created_at, id)
			`);

			await command(`
				CREATE TABLE IF NOT EXISTS db_usage_events (
					id String,
					organization_id String,
					database_id String,
					rows_read Int64,
					rows_written Int64,
					price Nullable(Float64),
					metadata_json String,
					query_hash Nullable(String),
					query_text Nullable(String),
					query_type Nullable(String),
					query_plan Nullable(String),
					duration_ms Nullable(Float64),
					created_at DateTime64(3, 'UTC')
				)
				ENGINE = MergeTree
				ORDER BY (database_id, created_at, id)
			`);

			await command(`
				CREATE TABLE IF NOT EXISTS queue_usage_events (
					id String,
					organization_id String,
					queue_id String,
					message_count Int64,
					price Nullable(Float64),
					metadata_json String,
					created_at DateTime64(3, 'UTC')
				)
				ENGINE = MergeTree
				ORDER BY (queue_id, created_at, id)
			`);

			await command(`
				CREATE TABLE IF NOT EXISTS workflow_usage_events (
					id String,
					organization_id String,
					workflow_id String,
					execution_count Int64,
					step_count Int64,
					price Nullable(Float64),
					metadata_json String,
					created_at DateTime64(3, 'UTC')
				)
				ENGINE = MergeTree
				ORDER BY (workflow_id, created_at, id)
			`);
		})();
	}

	await schemaPromise;
}

export async function closeClickHouse(): Promise<void> {
	await clickhouse.close();
}

export async function insertBuildLog(record: BuildLogRecord): Promise<void> {
	await ensureSchema();
	await clickhouse.insert({
		table: "build_logs",
		values: [
			{
				id: record.id,
				deployment_id: record.deploymentId,
				project_id: record.projectId ?? null,
				organization_id: record.organizationId ?? null,
				created_at: record.createdAt,
				level: record.level,
				message_json: JSON.stringify(record.message),
				command: record.command ?? null,
			},
		],
		format: "JSONEachRow",
	});
}

export async function insertLiveLog(record: LiveLogRecord): Promise<void> {
	await ensureSchema();
	await clickhouse.insert({
		table: "live_logs",
		values: [
			{
				id: record.id,
				deployment_id: record.deploymentId,
				project_id: record.projectId ?? null,
				organization_id: record.organizationId ?? null,
				request_url: record.requestUrl,
				level: record.level,
				kind: record.kind ?? "standard",
				message_json: JSON.stringify(record.message),
				metadata_json: JSON.stringify(record.metadata ?? null),
				timestamp: record.timestamp,
				price: record.price ?? null,
				trace_id: record.traceId ?? null,
				created_at: record.createdAt,
			},
		],
		format: "JSONEachRow",
	});
}

export async function insertRequestLog(record: RequestLogRecord): Promise<void> {
	await ensureSchema();
	await clickhouse.insert({
		table: "request_logs",
		values: [
			{
				id: record.id,
				deployment_id: record.deploymentId,
				project_id: record.projectId ?? null,
				organization_id: record.organizationId ?? null,
				method: record.method,
				path: record.path,
				url: record.url,
				headers_json: JSON.stringify(record.headers),
				status_code: record.statusCode ?? null,
				client_ip: record.clientIp ?? null,
				wall_time: record.wallTime ?? null,
				cpu_time: record.cpuTime ?? null,
				outcome: record.outcome ?? null,
				timestamp: record.timestamp,
				response_content_type: record.responseContentType ?? null,
				origin: record.origin ?? null,
				request_size: record.requestSize ?? null,
				response_size: record.responseSize ?? null,
				visitor_hash: record.visitorHash ?? null,
				trace_id: record.traceId ?? null,
				price: record.price ?? null,
				created_at: record.createdAt,
			},
		],
		format: "JSONEachRow",
	});
}

export async function insertInternalUsageEvent(
	record: InternalUsageEventRecord,
): Promise<void> {
	await ensureSchema();
	await clickhouse.insert({
		table: "internal_usage_events",
		values: [
			{
				id: record.id,
				organization_id: record.organizationId,
				project_id: record.projectId ?? null,
				user_id: record.userId ?? null,
				kind: record.kind,
				model: record.model ?? null,
				input_tokens: record.inputTokens ?? null,
				output_tokens: record.outputTokens ?? null,
				price: record.price ?? null,
				metadata_json: JSON.stringify(record.metadata ?? null),
				created_at: record.createdAt,
			},
		],
		format: "JSONEachRow",
	});
}

export async function insertDbUsageEvent(
	record: DbUsageEventRecord,
): Promise<void> {
	await ensureSchema();
	await clickhouse.insert({
		table: "db_usage_events",
		values: [
			{
				id: record.id,
				organization_id: record.organizationId,
				database_id: record.databaseId,
				rows_read: record.rowsRead,
				rows_written: record.rowsWritten,
				price: record.price ?? null,
				metadata_json: JSON.stringify(record.metadata ?? null),
				query_hash: record.queryHash ?? null,
				query_text: record.queryText ?? null,
				query_type: record.queryType ?? null,
				query_plan: record.queryPlan ?? null,
				duration_ms: record.durationMs ?? null,
				created_at: record.createdAt,
			},
		],
		format: "JSONEachRow",
	});
}

export async function insertQueueUsageEvent(
	record: QueueUsageEventRecord,
): Promise<void> {
	await ensureSchema();
	await clickhouse.insert({
		table: "queue_usage_events",
		values: [
			{
				id: record.id,
				organization_id: record.organizationId,
				queue_id: record.queueId,
				message_count: record.messageCount,
				price: record.price ?? null,
				metadata_json: JSON.stringify(record.metadata ?? null),
				created_at: record.createdAt,
			},
		],
		format: "JSONEachRow",
	});
}

export async function insertWorkflowUsageEvent(
	record: WorkflowUsageEventRecord,
): Promise<void> {
	await ensureSchema();
	await clickhouse.insert({
		table: "workflow_usage_events",
		values: [
			{
				id: record.id,
				organization_id: record.organizationId,
				workflow_id: record.workflowId,
				execution_count: record.executionCount,
				step_count: record.stepCount,
				price: record.price ?? null,
				metadata_json: JSON.stringify(record.metadata ?? null),
				created_at: record.createdAt,
			},
		],
		format: "JSONEachRow",
	});
}

function buildTimeFilter(column: string, since: Nullable<Date>): string {
	if (!since) {
		return "";
	}
	return ` AND ${column} >= toDateTime64('${since.toISOString()}', 3, 'UTC')`;
}

function buildDeploymentFilter(deploymentIds: string[]): string {
	if (deploymentIds.length === 0) {
		return "('')";
	}
	return `(${toCsvStringList(deploymentIds)})`;
}

export async function getBuildLogs(params: {
	deploymentIds: string[];
	deploymentId?: string | null;
	level?: string | null;
	limit: number;
}): Promise<{ logs: BuildLogRecord[]; total: number }> {
	await ensureSchema();
	const targetIds =
		params.deploymentId && params.deploymentIds.includes(params.deploymentId)
			? [params.deploymentId]
			: params.deploymentIds;
	const levelFilter = params.level
		? ` AND level = '${escapeString(params.level)}'`
		: "";
	const deploymentFilter = buildDeploymentFilter(targetIds);

	const [rows, countRows] = await Promise.all([
		queryJson<{
			id: string;
			deployment_id: string;
			project_id: string | null;
			organization_id: string | null;
			created_at: string;
			level: string;
			message_json: string;
			command: string | null;
		}>(`
			SELECT *
			FROM build_logs
			WHERE deployment_id IN ${deploymentFilter}${levelFilter}
			ORDER BY created_at DESC
			LIMIT ${params.limit}
		`),
		queryJson<{ count: string }>(`
			SELECT count() AS count
			FROM build_logs
			WHERE deployment_id IN ${deploymentFilter}${levelFilter}
		`),
	]);

	return {
		logs: rows
			.reverse()
			.map((row) => ({
				id: row.id,
				deploymentId: row.deployment_id,
				projectId: row.project_id,
				organizationId: row.organization_id,
				createdAt: row.created_at,
				level: toBuildLogLevelValue(row.level),
				message: parseJson(row.message_json, null),
				command: row.command,
			})),
		total: Number(countRows[0]?.count ?? 0),
	};
}

export async function getLiveLogs(params: {
	deploymentIds: string[];
	deploymentId?: string | null;
	since?: Date | null;
	level?: string | null;
	traceId?: string | null;
	limit: number;
	ascending: boolean;
}): Promise<{ logs: LiveLogRecord[]; total: number }> {
	await ensureSchema();
	const targetIds =
		params.deploymentId && params.deploymentIds.includes(params.deploymentId)
			? [params.deploymentId]
			: params.deploymentIds;
	const deploymentFilter = buildDeploymentFilter(targetIds);
	const timeFilter = buildTimeFilter("timestamp", params.since);
	const levelFilter = params.level
		? ` AND level = '${escapeString(params.level)}'`
		: "";
	const traceFilter = params.traceId
		? ` AND trace_id = '${escapeString(params.traceId)}'`
		: "";
	const order = params.ascending ? "ASC" : "DESC";

	const whereClause = `deployment_id IN ${deploymentFilter}${timeFilter}${levelFilter}${traceFilter}`;
	const [rows, countRows] = await Promise.all([
		queryJson<{
			id: string;
			deployment_id: string;
			project_id: string | null;
			organization_id: string | null;
			request_url: string;
			level: string;
			kind: string;
			message_json: string;
			metadata_json: string;
			timestamp: string;
			price: number | null;
			trace_id: string | null;
			created_at: string;
		}>(`
			SELECT *
			FROM live_logs
			WHERE ${whereClause}
			ORDER BY timestamp ${order}
			LIMIT ${params.limit}
		`),
		queryJson<{ count: string }>(`
			SELECT count() AS count
			FROM live_logs
			WHERE ${whereClause}
		`),
	]);

	return {
		logs: rows.map((row) => ({
			id: row.id,
			deploymentId: row.deployment_id,
			projectId: row.project_id,
			organizationId: row.organization_id,
			requestUrl: row.request_url,
			level: toLiveLogLevelValue(row.level),
			kind: row.kind,
			message: parseJson(row.message_json, null),
			metadata: parseJson(row.metadata_json, null),
			timestamp: row.timestamp,
			price: row.price,
			traceId: row.trace_id,
			createdAt: row.created_at,
		})),
		total: Number(countRows[0]?.count ?? 0),
	};
}

export async function getRequestLogs(params: {
	deploymentIds: string[];
	deploymentId?: string | null;
	since?: Date | null;
	traceId?: string | null;
	limit: number;
	ascending: boolean;
}): Promise<{ logs: RequestLogRecord[]; total: number }> {
	await ensureSchema();
	const targetIds =
		params.deploymentId && params.deploymentIds.includes(params.deploymentId)
			? [params.deploymentId]
			: params.deploymentIds;
	const deploymentFilter = buildDeploymentFilter(targetIds);
	const timeFilter = buildTimeFilter("timestamp", params.since);
	const traceFilter = params.traceId
		? ` AND trace_id = '${escapeString(params.traceId)}'`
		: "";
	const order = params.ascending ? "ASC" : "DESC";
	const whereClause = `deployment_id IN ${deploymentFilter}${timeFilter}${traceFilter}`;

	const [rows, countRows] = await Promise.all([
		queryJson<{
			id: string;
			deployment_id: string;
			project_id: string | null;
			organization_id: string | null;
			method: string;
			path: string;
			url: string;
			headers_json: string;
			status_code: number | null;
			client_ip: string | null;
			wall_time: number | null;
			cpu_time: number | null;
			outcome: string | null;
			timestamp: string;
			response_content_type: string | null;
			origin: string | null;
			request_size: number | null;
			response_size: number | null;
			visitor_hash: string | null;
			trace_id: string | null;
			price: number | null;
			created_at: string;
		}>(`
			SELECT *
			FROM request_logs
			WHERE ${whereClause}
			ORDER BY timestamp ${order}
			LIMIT ${params.limit}
		`),
		queryJson<{ count: string }>(`
			SELECT count() AS count
			FROM request_logs
			WHERE ${whereClause}
		`),
	]);

	return {
		logs: rows.map((row) => ({
			id: row.id,
			deploymentId: row.deployment_id,
			projectId: row.project_id,
			organizationId: row.organization_id,
			method: row.method,
			path: row.path,
			url: row.url,
			headers: parseJson<Record<string, string>>(row.headers_json, {}),
			statusCode: row.status_code,
			clientIp: row.client_ip,
			wallTime: row.wall_time,
			cpuTime: row.cpu_time,
			outcome: row.outcome,
			timestamp: row.timestamp,
			responseContentType: row.response_content_type,
			origin: row.origin,
			requestSize: row.request_size,
			responseSize: row.response_size,
			visitorHash: row.visitor_hash,
			traceId: row.trace_id,
			price: row.price,
			createdAt: row.created_at,
		})),
		total: Number(countRows[0]?.count ?? 0),
	};
}

export async function getAnalyticsSummary(params: {
	deploymentIds: string[];
	since: Date;
}): Promise<AnalyticsSummary> {
	await ensureSchema();
	const deploymentFilter = buildDeploymentFilter(params.deploymentIds);
	const since = params.since.toISOString();

	const [requestRows, errorRows] = await Promise.all([
		queryJson<{
			total_requests: number;
			unique_visitors: number;
			pageviews: number;
			request_errors: number;
			total_request_size: number;
			total_response_size: number;
			avg_wall_time: number | null;
			max_wall_time: number | null;
		}>(`
			SELECT
				count() AS total_requests,
				uniqExactIf(visitor_hash, visitor_hash IS NOT NULL AND visitor_hash != '') AS unique_visitors,
				countIf(status_code >= 200 AND status_code < 300 AND response_content_type LIKE '%text/html%') AS pageviews,
				countIf(status_code >= 500) AS request_errors,
				sum(ifNull(request_size, 0)) AS total_request_size,
				sum(ifNull(response_size, 0)) AS total_response_size,
				avgOrNull(wall_time) AS avg_wall_time,
				maxOrNull(wall_time) AS max_wall_time
			FROM request_logs
			WHERE deployment_id IN ${deploymentFilter}
			  AND timestamp >= toDateTime64('${since}', 3, 'UTC')
		`),
		queryJson<{ live_log_errors: number }>(`
			SELECT countIf(level = 'error') AS live_log_errors
			FROM live_logs
			WHERE deployment_id IN ${deploymentFilter}
			  AND timestamp >= toDateTime64('${since}', 3, 'UTC')
		`),
	]);

	const requestRow = requestRows[0];
	const liveLogErrors = Number(errorRows[0]?.live_log_errors ?? 0);
	const requestErrors = Number(requestRow?.request_errors ?? 0);

	return {
		totalRequests: Number(requestRow?.total_requests ?? 0),
		uniqueVisitors: Number(requestRow?.unique_visitors ?? 0),
		pageviews: Number(requestRow?.pageviews ?? 0),
		errors: requestErrors + liveLogErrors,
		requestErrors,
		liveLogErrors,
		totalRequestSize: Number(requestRow?.total_request_size ?? 0),
		totalResponseSize: Number(requestRow?.total_response_size ?? 0),
		avgWallTime:
			requestRow?.avg_wall_time === null
				? null
				: Number(requestRow?.avg_wall_time ?? 0),
		maxWallTime:
			requestRow?.max_wall_time === null
				? null
				: Number(requestRow?.max_wall_time ?? 0),
	};
}

export async function getAnalyticsTimeSeries(params: {
	deploymentIds: string[];
	since: Date;
}): Promise<TimeSeriesPoint[]> {
	await ensureSchema();
	const deploymentFilter = buildDeploymentFilter(params.deploymentIds);
	const since = params.since.toISOString();

	return await queryJson<TimeSeriesPoint>(`
		SELECT
			toStartOfHour(timestamp) AS periodStart,
			count() AS totalRequests,
			uniqExactIf(visitor_hash, visitor_hash IS NOT NULL AND visitor_hash != '') AS uniqueVisitors,
			countIf(status_code >= 200 AND status_code < 300 AND response_content_type LIKE '%text/html%') AS pageviews,
			countIf(status_code >= 500) AS requestErrors,
			0 AS liveLogErrors,
			countIf(status_code >= 500) AS errors,
			sum(ifNull(request_size, 0)) AS totalRequestSize,
			sum(ifNull(response_size, 0)) AS totalResponseSize,
			avgOrNull(wall_time) AS avgWallTime,
			maxOrNull(wall_time) AS maxWallTime
		FROM request_logs
		WHERE deployment_id IN ${deploymentFilter}
		  AND timestamp >= toDateTime64('${since}', 3, 'UTC')
		GROUP BY periodStart
		ORDER BY periodStart ASC
	`);
}

export async function getTopBreakdown(params: {
	deploymentIds: string[];
	since: Date;
	column: "path" | "origin";
	limit: number;
}): Promise<Array<{ value: string; count: number }>> {
	await ensureSchema();
	const deploymentFilter = buildDeploymentFilter(params.deploymentIds);
	const since = params.since.toISOString();
	const column =
		params.column === "origin" ? "ifNull(origin, 'direct')" : "path";

	return await queryJson<{ value: string; count: number }>(`
		SELECT ${column} AS value, count() AS count
		FROM request_logs
		WHERE deployment_id IN ${deploymentFilter}
		  AND timestamp >= toDateTime64('${since}', 3, 'UTC')
		GROUP BY value
		ORDER BY count DESC
		LIMIT ${params.limit}
	`);
}

export async function getStatusCodeBreakdown(params: {
	deploymentIds: string[];
	since: Date;
}): Promise<Array<{ code: string; count: number }>> {
	await ensureSchema();
	const deploymentFilter = buildDeploymentFilter(params.deploymentIds);
	const since = params.since.toISOString();

	return await queryJson<{ code: string; count: number }>(`
		SELECT toString(status_code) AS code, count() AS count
		FROM request_logs
		WHERE deployment_id IN ${deploymentFilter}
		  AND timestamp >= toDateTime64('${since}', 3, 'UTC')
		  AND status_code IS NOT NULL
		GROUP BY code
		ORDER BY count DESC
	`);
}

export async function getDatabaseInsights(params: {
	databaseId: string;
	since: Date;
	sortBy: "duration" | "calls" | "rowsRead" | "rowsWritten";
	limit: number;
}): Promise<{
	summary: {
		totalQueries: number;
		uniqueQueries: number;
		totalDurationMs: number;
		totalRowsRead: number;
		totalRowsWritten: number;
	};
	topQueries: QueryInsightsSummary[];
}> {
	await ensureSchema();
	const since = params.since.toISOString();

	const rows = await queryJson<QueryInsightsSummary>(`
		SELECT
			query_hash AS queryHash,
			any(query_text) AS queryText,
			any(ifNull(query_type, 'OTHER')) AS queryType,
			count() AS totalCalls,
			sum(ifNull(duration_ms, 0)) AS totalDurationMs,
			avg(ifNull(duration_ms, 0)) AS avgDurationMs,
			max(ifNull(duration_ms, 0)) AS maxDurationMs,
			sum(rows_read) AS totalRowsRead,
			sum(rows_written) AS totalRowsWritten
		FROM db_usage_events
		WHERE database_id = '${escapeString(params.databaseId)}'
		  AND created_at >= toDateTime64('${since}', 3, 'UTC')
		  AND query_hash IS NOT NULL
		  AND query_text IS NOT NULL
		GROUP BY queryHash
		ORDER BY ${
			params.sortBy === "calls"
				? "totalCalls"
				: params.sortBy === "rowsRead"
					? "totalRowsRead"
					: params.sortBy === "rowsWritten"
						? "totalRowsWritten"
						: "totalDurationMs"
		} DESC
		LIMIT ${params.limit}
	`);

	return {
		summary: {
			totalQueries: rows.reduce((sum, row) => sum + row.totalCalls, 0),
			uniqueQueries: rows.length,
			totalDurationMs: rows.reduce((sum, row) => sum + row.totalDurationMs, 0),
			totalRowsRead: rows.reduce((sum, row) => sum + row.totalRowsRead, 0),
			totalRowsWritten: rows.reduce(
				(sum, row) => sum + row.totalRowsWritten,
				0,
			),
		},
		topQueries: rows,
	};
}

export async function getDatabaseQueryDetail(params: {
	databaseId: string;
	queryHash: string;
	since: Date;
}): Promise<{
	queries: QueryInsightsSummary[];
	planSamples: QueryPlanSample[];
}> {
	await ensureSchema();
	const since = params.since.toISOString();
	const queryHash = escapeString(params.queryHash);
	const databaseId = escapeString(params.databaseId);

	const [queries, planSamples] = await Promise.all([
		queryJson<QueryInsightsSummary>(`
			SELECT
				query_hash AS queryHash,
				any(query_text) AS queryText,
				any(ifNull(query_type, 'OTHER')) AS queryType,
				count() AS totalCalls,
				sum(ifNull(duration_ms, 0)) AS totalDurationMs,
				avg(ifNull(duration_ms, 0)) AS avgDurationMs,
				max(ifNull(duration_ms, 0)) AS maxDurationMs,
				sum(rows_read) AS totalRowsRead,
				sum(rows_written) AS totalRowsWritten
			FROM db_usage_events
			WHERE database_id = '${databaseId}'
			  AND query_hash = '${queryHash}'
			  AND created_at >= toDateTime64('${since}', 3, 'UTC')
			GROUP BY queryHash
		`),
		queryJson<QueryPlanSample>(`
			SELECT
				id,
				toString(created_at) AS createdAt,
				query_plan AS queryPlan,
				ifNull(duration_ms, 0) AS durationMs,
				rows_read AS rowsRead,
				rows_written AS rowsWritten
			FROM db_usage_events
			WHERE database_id = '${databaseId}'
			  AND query_hash = '${queryHash}'
			  AND created_at >= toDateTime64('${since}', 3, 'UTC')
			  AND query_plan IS NOT NULL
			ORDER BY created_at DESC
			LIMIT 50
		`),
	]);

	return { queries, planSamples };
}

export async function getUsageEventsTotalPrice(params: {
	table:
		| "internal_usage_events"
		| "db_usage_events"
		| "queue_usage_events"
		| "workflow_usage_events";
	organizationId: string;
	since?: Date | null;
	until?: Date | null;
}): Promise<number> {
	await ensureSchema();
	let whereClause = `organization_id = '${escapeString(params.organizationId)}'`;
	if (params.since) {
		whereClause += ` AND created_at >= toDateTime64('${params.since.toISOString()}', 3, 'UTC')`;
	}
	if (params.until) {
		whereClause += ` AND created_at < toDateTime64('${params.until.toISOString()}', 3, 'UTC')`;
	}

	const rows = await queryJson<{ total: number }>(`
		SELECT sum(ifNull(price, 0)) AS total
		FROM ${params.table}
		WHERE ${whereClause}
	`);

	return Number(rows[0]?.total ?? 0);
}
