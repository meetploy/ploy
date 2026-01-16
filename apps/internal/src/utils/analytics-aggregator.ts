import { db, eq, LiveLogLevel, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { isBrowserUserAgent } from "./visitor-hash.js";

const AGGREGATION_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const AGGREGATION_DELAY_MINUTES = 5; // Run 5 minutes past the hour

let aggregatorTimeoutId: ReturnType<typeof setTimeout> | null = null;
let isAggregating = false;

interface RequestLogRow {
	id: string;
	deploymentId: string;
	method: string;
	path: string;
	url: string;
	headers: Record<string, string> | null;
	statusCode: number | null;
	wallTime: number | null;
	cpuTime: number | null;
	responseContentType: string | null;
	origin: string | null;
	requestSize: number | null;
	responseSize: number | null;
	visitorHash: string | null;
	timestamp: Date;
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
	const requestLogs = await db.query.requestLog.findMany({
		where: {
			timestamp: {
				gte: hourStart,
				lt: hourEnd,
			},
			processedAt: { isNotNull: true },
		},
		columns: {
			deploymentId: true,
		},
	});

	// Get unique deployment IDs
	const uniqueDeploymentIds = [
		...new Set(requestLogs.map((r) => r.deploymentId)),
	];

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
	// Fetch all request logs for this hour
	const requests = (await db.query.requestLog.findMany({
		where: {
			deploymentId,
			timestamp: {
				gte: hourStart,
				lt: hourEnd,
			},
			processedAt: { isNotNull: true },
		},
	})) as RequestLogRow[];

	// Fetch error-level live logs for this hour
	const errorLogs = await db.query.liveLog.findMany({
		where: {
			deploymentId,
			level: LiveLogLevel.ERROR,
			timestamp: {
				gte: hourStart,
				lt: hourEnd,
			},
			processedAt: { isNotNull: true },
		},
	});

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
		const ua = r.headers?.["user-agent"] || r.headers?.["User-Agent"];
		const isBrowser = isBrowserUserAgent(ua);
		return is2xx && isHtml && isBrowser;
	}).length;

	// Errors: 5xx status codes + live log errors
	const requestErrors = requests.filter(
		(r) => r.statusCode && r.statusCode >= 500,
	).length;
	const liveLogErrors = errorLogs.length;
	const totalErrors = requestErrors + liveLogErrors;

	// Bandwidth
	const totalRequestSize = requests.reduce(
		(sum, r) => sum + (r.requestSize || 0),
		0,
	);
	const totalResponseSize = requests.reduce(
		(sum, r) => sum + (r.responseSize || 0),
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
 * Aggregate analytics data for the previous completed hour
 */
async function aggregateHourlyData(hourStart: Date): Promise<void> {
	const hourEnd = new Date(hourStart.getTime() + AGGREGATION_INTERVAL_MS);

	logger.info("Starting hourly analytics aggregation", {
		hourStart: hourStart.toISOString(),
		hourEnd: hourEnd.toISOString(),
	});

	// Get all deployments that had requests in this hour
	const deploymentsWithActivity = await getDeploymentsWithActivity(
		hourStart,
		hourEnd,
	);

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

/**
 * Schedule the next aggregation run
 */
function scheduleNextAggregation(): void {
	const now = new Date();

	// Calculate next run time (AGGREGATION_DELAY_MINUTES past the next hour)
	const nextHour = new Date(now);
	nextHour.setMinutes(AGGREGATION_DELAY_MINUTES, 0, 0);

	if (nextHour <= now) {
		// Already past this hour's run time, schedule for next hour
		nextHour.setHours(nextHour.getHours() + 1);
	}

	const delay = nextHour.getTime() - now.getTime();

	logger.debug("Scheduling next analytics aggregation", {
		nextRun: nextHour.toISOString(),
		delayMs: delay,
	});

	aggregatorTimeoutId = setTimeout(async () => {
		if (isAggregating) {
			logger.warn("Previous aggregation still running, skipping this run");
			scheduleNextAggregation();
			return;
		}

		isAggregating = true;

		try {
			// Aggregate the previous hour's data
			const previousHourStart = new Date(nextHour);
			previousHourStart.setHours(previousHourStart.getHours() - 1);
			previousHourStart.setMinutes(0, 0, 0);

			await aggregateHourlyData(previousHourStart);
		} catch (error) {
			logger.error("Error in scheduled analytics aggregation", {
				error: error instanceof Error ? error : new Error(String(error)),
			});
		} finally {
			isAggregating = false;
		}

		// Schedule the next run
		scheduleNextAggregation();
	}, delay);
}

/**
 * Start the analytics aggregator
 */
export async function startAnalyticsAggregator(): Promise<void> {
	if (aggregatorTimeoutId !== null) {
		logger.info("Analytics aggregator is already running");
		return;
	}

	logger.info("Starting analytics aggregator...");

	// Run aggregation for the previous hour immediately on startup
	const now = new Date();
	const previousHourStart = new Date(now);
	previousHourStart.setMinutes(0, 0, 0);
	previousHourStart.setHours(previousHourStart.getHours() - 1);

	try {
		isAggregating = true;
		await aggregateHourlyData(previousHourStart);
	} catch (error) {
		logger.error("Error in initial analytics aggregation", {
			error: error instanceof Error ? error : new Error(String(error)),
		});
	} finally {
		isAggregating = false;
	}

	// Schedule hourly aggregation
	scheduleNextAggregation();

	logger.info("Analytics aggregator started");
}

/**
 * Stop the analytics aggregator
 */
export async function stopAnalyticsAggregator(): Promise<void> {
	if (aggregatorTimeoutId === null) {
		logger.info("Analytics aggregator is not running");
		return;
	}

	logger.info("Stopping analytics aggregator...");
	clearTimeout(aggregatorTimeoutId);
	aggregatorTimeoutId = null;

	// Wait for any in-progress aggregation to complete
	const waitForAggregation = async (): Promise<void> => {
		if (!isAggregating) {
			return;
		}
		logger.info("Waiting for in-progress aggregation to complete...");
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 1000);
		});
		return await waitForAggregation();
	};
	await waitForAggregation();

	logger.info("Analytics aggregator stopped");
}
