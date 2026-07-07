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
import { isBrowserUserAgent } from "@meetploy/shared";

const HOUR_MS = 60 * 60 * 1000; // 1 hour (bucket size)

interface RequestLogRow {
	statusCode: number | null;
	responseContentType: string | null;
	wallTime: number | null;
	requestSize: number | null;
	responseSize: number | null;
	visitorHash: string | null;
	path: string;
	origin: string | null;
	userAgent: string | null;
}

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
	// Fetch only the columns needed for aggregation. The user agent is
	// extracted from the headers jsonb server-side so the full headers payload
	// is never shipped to the worker.
	const requests: RequestLogRow[] = await db
		.select({
			statusCode: tables.requestLog.statusCode,
			responseContentType: tables.requestLog.responseContentType,
			wallTime: tables.requestLog.wallTime,
			requestSize: tables.requestLog.requestSize,
			responseSize: tables.requestLog.responseSize,
			visitorHash: tables.requestLog.visitorHash,
			path: tables.requestLog.path,
			origin: tables.requestLog.origin,
			userAgent: sql<
				string | null
			>`coalesce(${tables.requestLog.headers}->>'user-agent', ${tables.requestLog.headers}->>'User-Agent')`,
		})
		.from(tables.requestLog)
		.where(
			and(
				eq(tables.requestLog.deploymentId, deploymentId),
				gte(tables.requestLog.timestamp, hourStart),
				lt(tables.requestLog.timestamp, hourEnd),
				isNotNull(tables.requestLog.processedAt),
			),
		);

	// Count error-level live logs for this hour
	const [errorLogCount] = await db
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
		);

	// Calculate metrics
	const totalRequests = requests.length;

	// Unique visitors by visitor hash
	const uniqueVisitorHashes = new Set(
		requests.map((r) => r.visitorHash).filter(Boolean),
	);
	const uniqueVisitors = uniqueVisitorHashes.size;

	// Pageviews: 2xx status + text/html + browser UA
	const pageviews = requests.filter((r) => {
		const is2xx = r.statusCode && r.statusCode >= 200 && r.statusCode < 300;
		const isHtml = r.responseContentType?.includes("text/html");
		const isBrowser = isBrowserUserAgent(r.userAgent);
		return is2xx && isHtml && isBrowser;
	}).length;

	// Errors: 5xx status codes + live log errors
	const requestErrors = requests.filter(
		(r) => r.statusCode && r.statusCode >= 500,
	).length;
	const liveLogErrors = errorLogCount?.value ?? 0;
	const totalErrors = requestErrors + liveLogErrors;

	// Bandwidth
	const totalRequestSize = requests.reduce(
		(sum, r) => sum + (r.requestSize ?? 0),
		0,
	);
	const totalResponseSize = requests.reduce(
		(sum, r) => sum + (r.responseSize ?? 0),
		0,
	);

	// Performance
	const wallTimes = requests
		.map((r) => r.wallTime)
		.filter((t): t is number => t !== null);
	const avgWallTime =
		wallTimes.length > 0
			? wallTimes.reduce((sum, t) => sum + t, 0) / wallTimes.length
			: null;
	const maxWallTime = wallTimes.length > 0 ? Math.max(...wallTimes) : null;

	// Breakdowns (limit to top 50 entries each)
	const contentTypeBreakdown: Record<string, number> = {};
	const originBreakdown: Record<string, number> = {};
	const pathBreakdown: Record<string, number> = {};
	const statusCodeBreakdown: Record<string, number> = {};

	for (const req of requests) {
		if (req.responseContentType) {
			contentTypeBreakdown[req.responseContentType] =
				(contentTypeBreakdown[req.responseContentType] || 0) + 1;
		}
		if (req.origin) {
			originBreakdown[req.origin] = (originBreakdown[req.origin] || 0) + 1;
		} else {
			originBreakdown["direct"] = (originBreakdown["direct"] || 0) + 1;
		}
		if (req.path) {
			pathBreakdown[req.path] = (pathBreakdown[req.path] || 0) + 1;
		}
		if (req.statusCode) {
			const code = req.statusCode.toString();
			statusCodeBreakdown[code] = (statusCodeBreakdown[code] || 0) + 1;
		}
	}

	// Limit breakdowns to top 50 entries
	const limitBreakdown = (
		breakdown: Record<string, number>,
		limit = 50,
	): Record<string, number> => {
		const sorted = Object.entries(breakdown)
			.sort((a, b) => b[1] - a[1])
			.slice(0, limit);
		return Object.fromEntries(sorted);
	};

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
				contentTypeBreakdown: limitBreakdown(contentTypeBreakdown),
				originBreakdown: limitBreakdown(originBreakdown),
				pathBreakdown: limitBreakdown(pathBreakdown),
				statusCodeBreakdown: limitBreakdown(statusCodeBreakdown),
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
			contentTypeBreakdown: limitBreakdown(contentTypeBreakdown),
			originBreakdown: limitBreakdown(originBreakdown),
			pathBreakdown: limitBreakdown(pathBreakdown),
			statusCodeBreakdown: limitBreakdown(statusCodeBreakdown),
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
