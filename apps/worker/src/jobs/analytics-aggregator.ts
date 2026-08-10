import {
	and,
	count,
	db,
	eq,
	gte,
	isNotNull,
	LiveLogLevel,
	lt,
	sql,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { BOT_UA_PATTERN, BROWSER_UA_PATTERN } from "@meetploy/shared";

const HOUR_MS = 60 * 60 * 1000; // 1 hour (bucket size)
const BREAKDOWN_LIMIT = 50;

interface DeploymentWithProject {
	deploymentId: string;
	projectId: string;
}

/**
 * Get all deployments with activity in a specific hour
 */
async function getDeploymentsWithActivity(
	hourStart: Date,
	hourEnd: Date,
): Promise<DeploymentWithProject[]> {
	const activeDeployments = await db
		.selectDistinct({ deploymentId: tables.requestLog.deploymentId })
		.from(tables.requestLog)
		.where(
			and(
				gte(tables.requestLog.timestamp, hourStart),
				lt(tables.requestLog.timestamp, hourEnd),
				isNotNull(tables.requestLog.processedAt),
			),
		);

	const uniqueDeploymentIds = activeDeployments.map((d) => d.deploymentId);

	if (uniqueDeploymentIds.length === 0) {
		return [];
	}

	// Get project IDs for these deployments
	const deployments = await db.query.deployment.findMany({
		where: {
			id: { in: uniqueDeploymentIds },
		},
		columns: {
			id: true,
			projectId: true,
		},
	});

	return deployments.map((d) => ({
		deploymentId: d.id,
		projectId: d.projectId,
	}));
}

/**
 * Aggregate analytics data for a specific deployment hour
 */
async function aggregateDeploymentHour(
	projectId: string,
	deploymentId: string,
	hourStart: Date,
	hourEnd: Date,
): Promise<void> {
	const requestLogWhere = () =>
		and(
			eq(tables.requestLog.deploymentId, deploymentId),
			gte(tables.requestLog.timestamp, hourStart),
			lt(tables.requestLog.timestamp, hourEnd),
			isNotNull(tables.requestLog.processedAt),
		);

	// The user agent is extracted from the headers jsonb server-side so the
	// headers payload never leaves Postgres.
	const userAgent = sql`coalesce(${tables.requestLog.headers}->>'user-agent', ${tables.requestLog.headers}->>'User-Agent')`;

	// All metrics are aggregated in Postgres; only the final numbers and the
	// top-N breakdown rows are shipped to the worker.
	const [
		[totals],
		[errorLogCount],
		contentTypeRows,
		originRows,
		pathRows,
		statusCodeRows,
	] = await Promise.all([
		db
			.select({
				totalRequests: count(),
				uniqueVisitors:
					sql`count(distinct ${tables.requestLog.visitorHash}) filter (where ${tables.requestLog.visitorHash} <> '')`.mapWith(
						Number,
					),
				// Pageviews: 2xx status + text/html + browser UA
				pageviews:
					sql`count(*) filter (where ${tables.requestLog.statusCode} between 200 and 299 and ${tables.requestLog.responseContentType} like '%text/html%' and ${userAgent} !~* ${BOT_UA_PATTERN} and ${userAgent} ~* ${BROWSER_UA_PATTERN})`.mapWith(
						Number,
					),
				requestErrors:
					sql`count(*) filter (where ${tables.requestLog.statusCode} >= 500)`.mapWith(
						Number,
					),
				totalRequestSize:
					sql`coalesce(sum(${tables.requestLog.requestSize}), 0)`.mapWith(
						Number,
					),
				totalResponseSize:
					sql`coalesce(sum(${tables.requestLog.responseSize}), 0)`.mapWith(
						Number,
					),
				avgWallTime: sql<
					number | null
				>`avg(${tables.requestLog.wallTime})::float8`,
				maxWallTime: sql<
					number | null
				>`max(${tables.requestLog.wallTime})::float8`,
			})
			.from(tables.requestLog)
			.where(requestLogWhere()),
		// Count error-level live logs for this hour
		db
			.select({ value: count() })
			.from(tables.liveLog)
			.where(
				and(
					eq(tables.liveLog.deploymentId, deploymentId),
					eq(tables.liveLog.level, LiveLogLevel.ERROR),
					gte(tables.liveLog.timestamp, hourStart),
					lt(tables.liveLog.timestamp, hourEnd),
					isNotNull(tables.liveLog.processedAt),
				),
			),
		// Breakdowns (top 50 entries each)
		db
			.select({
				key: tables.requestLog.responseContentType,
				count: count(),
			})
			.from(tables.requestLog)
			.where(
				and(
					requestLogWhere(),
					isNotNull(tables.requestLog.responseContentType),
				),
			)
			.groupBy(tables.requestLog.responseContentType)
			.orderBy(sql`count(*) desc`)
			.limit(BREAKDOWN_LIMIT),
		db
			.select({
				key: sql<string>`coalesce(${tables.requestLog.origin}, 'direct')`,
				count: count(),
			})
			.from(tables.requestLog)
			.where(requestLogWhere())
			.groupBy(sql`coalesce(${tables.requestLog.origin}, 'direct')`)
			.orderBy(sql`count(*) desc`)
			.limit(BREAKDOWN_LIMIT),
		db
			.select({
				key: tables.requestLog.path,
				count: count(),
			})
			.from(tables.requestLog)
			.where(and(requestLogWhere(), sql`${tables.requestLog.path} <> ''`))
			.groupBy(tables.requestLog.path)
			.orderBy(sql`count(*) desc`)
			.limit(BREAKDOWN_LIMIT),
		db
			.select({
				key: sql<string>`${tables.requestLog.statusCode}::text`,
				count: count(),
			})
			.from(tables.requestLog)
			.where(and(requestLogWhere(), isNotNull(tables.requestLog.statusCode)))
			.groupBy(tables.requestLog.statusCode)
			.orderBy(sql`count(*) desc`)
			.limit(BREAKDOWN_LIMIT),
	]);

	const totalRequests = totals?.totalRequests ?? 0;
	const uniqueVisitors = totals?.uniqueVisitors ?? 0;
	const pageviews = totals?.pageviews ?? 0;
	const requestErrors = totals?.requestErrors ?? 0;
	const totalRequestSize = totals?.totalRequestSize ?? 0;
	const totalResponseSize = totals?.totalResponseSize ?? 0;
	const avgWallTime = totals?.avgWallTime ?? null;
	const maxWallTime = totals?.maxWallTime ?? null;

	const liveLogErrors = errorLogCount?.value ?? 0;
	const totalErrors = requestErrors + liveLogErrors;

	const toBreakdown = (
		rows: { key: string | null; count: number }[],
	): Record<string, number> => {
		const breakdown: Record<string, number> = {};
		for (const row of rows) {
			if (row.key !== null) {
				breakdown[row.key] = row.count;
			}
		}
		return breakdown;
	};

	const contentTypeBreakdown = toBreakdown(contentTypeRows);
	const originBreakdown = toBreakdown(originRows);
	const pathBreakdown = toBreakdown(pathRows);
	const statusCodeBreakdown = toBreakdown(statusCodeRows);

	// Check if record exists
	const existing = await db.query.projectAnalyticsHourly.findFirst({
		where: {
			projectId,
			deploymentId,
			periodStart: { eq: hourStart },
		},
	});

	if (existing) {
		// Update existing record
		await db
			.update(tables.projectAnalyticsHourly)
			.set({
				totalRequests,
				uniqueVisitors,
				pageviews,
				errors: totalErrors,
				requestErrors,
				liveLogErrors,
				totalRequestSize,
				totalResponseSize,
				avgWallTime,
				maxWallTime,
				contentTypeBreakdown,
				originBreakdown,
				pathBreakdown,
				statusCodeBreakdown,
				processedAt: new Date(),
			})
			.where(eq(tables.projectAnalyticsHourly.id, existing.id));
	} else {
		// Insert new record
		await db.insert(tables.projectAnalyticsHourly).values({
			periodStart: hourStart,
			projectId,
			deploymentId,
			totalRequests,
			uniqueVisitors,
			pageviews,
			errors: totalErrors,
			requestErrors,
			liveLogErrors,
			totalRequestSize,
			totalResponseSize,
			avgWallTime,
			maxWallTime,
			contentTypeBreakdown,
			originBreakdown,
			pathBreakdown,
			statusCodeBreakdown,
			processedAt: new Date(),
		});
	}
}

/**
 * Aggregate analytics data for the current hourly bucket.
 * Runs as a locked worker job so only one instance aggregates at a time.
 */
export async function processAnalyticsAggregationJob(): Promise<void> {
	const hourStart = new Date();
	hourStart.setMinutes(0, 0, 0);
	const hourEnd = new Date(hourStart.getTime() + HOUR_MS);

	const deploymentsWithActivity = await getDeploymentsWithActivity(
		hourStart,
		hourEnd,
	);

	if (deploymentsWithActivity.length === 0) {
		return;
	}

	let processed = 0;
	let errors = 0;

	for (const { deploymentId, projectId } of deploymentsWithActivity) {
		try {
			await aggregateDeploymentHour(
				projectId,
				deploymentId,
				hourStart,
				hourEnd,
			);
			processed++;
		} catch (error) {
			errors++;
			logger.error("Failed to aggregate deployment hour", {
				projectId,
				deploymentId,
				hourStart: hourStart.toISOString(),
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	logger.info("Completed hourly analytics aggregation", {
		hourStart: hourStart.toISOString(),
		deploymentsProcessed: processed,
		errors,
	});
}
