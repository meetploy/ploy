import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { sumBreakdown, sumStatusCodes } from "@/lib/analytics-breakdown.js";
import {
	analyticsMetricSchema,
	analyticsSummarySchema,
	analyticsTimeRangeSchema,
	analyticsTimeSeries,
	countedSummary,
	readAnalyticsHours,
	requestLogsSchema,
	summarizeAnalyticsHours,
} from "@/lib/analytics-hourly.js";
import { verifyProjectAccess } from "@/lib/project-access.js";
import { generateHourlyBuckets, getTimeThreshold } from "@/lib/time.js";

import { AnalyticsDimension, RequestLogs } from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";

export const analyticsRoutes = new OpenAPIHono<ServerTypes>();

// Schema for time series data point
const timeSeriesDataPointSchema = z.object({
	timestamp: z.string(),
	value: z.number(),
});

// Schema for path breakdown
const pathBreakdownSchema = z.object({
	path: z.string(),
	count: z.number(),
});

// Schema for origin breakdown
const originBreakdownSchema = z.object({
	origin: z.string(),
	count: z.number(),
});

// Schema for status code breakdown
const statusCodeBreakdownSchema = z.object({
	statusCode: z.string(),
	count: z.number(),
});

// ============================================================================
// GET /projects/{id}/analytics/summary
// ============================================================================

const getSummaryRoute = createRoute({
	method: "get",
	path: "/{id}/analytics/summary",
	request: {
		params: z.object({
			id: z.string(),
		}),
		query: z.object({
			timeRange: analyticsTimeRangeSchema,
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						requestLogs: requestLogsSchema,
						summary: analyticsSummarySchema,
					}),
				},
			},
			description: "Analytics summary for the specified time range",
		},
	},
});

analyticsRoutes.openapi(getSummaryRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.param();
	const { timeRange } = c.req.valid("query");

	const { requestLogs } = await verifyProjectAccess(user.id, id);

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const hours = await readAnalyticsHours([id], threshold);

	const summary = summarizeAnalyticsHours(hours);
	return c.json({
		requestLogs,
		summary:
			requestLogs === RequestLogs.OFF ? countedSummary(summary) : summary,
	});
});

// ============================================================================
// GET /projects/{id}/analytics/timeseries
// ============================================================================

const getTimeSeriesRoute = createRoute({
	method: "get",
	path: "/{id}/analytics/timeseries",
	request: {
		params: z.object({
			id: z.string(),
		}),
		query: z.object({
			timeRange: analyticsTimeRangeSchema,
			metric: analyticsMetricSchema,
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						requestLogs: requestLogsSchema,
						data: z.array(timeSeriesDataPointSchema),
					}),
				},
			},
			description: "Time series data for the specified metric",
		},
	},
});

analyticsRoutes.openapi(getTimeSeriesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.param();
	const { timeRange, metric } = c.req.valid("query");

	const { requestLogs } = await verifyProjectAccess(user.id, id);

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	// Generate all hourly buckets for the time range
	const buckets = generateHourlyBuckets(timeRange);

	const hours = await readAnalyticsHours([id], threshold);

	const data = analyticsTimeSeries(buckets, hours, metric, requestLogs);

	return c.json({ requestLogs, data });
});

// ============================================================================
// GET /projects/{id}/analytics/top-paths
// ============================================================================

const getTopPathsRoute = createRoute({
	method: "get",
	path: "/{id}/analytics/top-paths",
	request: {
		params: z.object({
			id: z.string(),
		}),
		query: z.object({
			timeRange: analyticsTimeRangeSchema,
			limit: z.coerce.number().min(1).max(100).default(10),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						requestLogs: requestLogsSchema,
						paths: z.array(pathBreakdownSchema),
					}),
				},
			},
			description: "Top paths by request count",
		},
	},
});

analyticsRoutes.openapi(getTopPathsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.param();
	const { timeRange, limit } = c.req.valid("query");

	const { requestLogs } = await verifyProjectAccess(user.id, id);

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const rows =
		requestLogs === RequestLogs.OFF
			? []
			: await sumBreakdown([id], AnalyticsDimension.PATH, threshold, limit);

	const paths = rows.map((row) => ({ path: row.key, count: row.count }));

	return c.json({ requestLogs, paths });
});

// ============================================================================
// GET /projects/{id}/analytics/top-origins
// ============================================================================

const getTopOriginsRoute = createRoute({
	method: "get",
	path: "/{id}/analytics/top-origins",
	request: {
		params: z.object({
			id: z.string(),
		}),
		query: z.object({
			timeRange: analyticsTimeRangeSchema,
			limit: z.coerce.number().min(1).max(100).default(10),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						requestLogs: requestLogsSchema,
						origins: z.array(originBreakdownSchema),
					}),
				},
			},
			description: "Top origins/referrers by request count",
		},
	},
});

analyticsRoutes.openapi(getTopOriginsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.param();
	const { timeRange, limit } = c.req.valid("query");

	const { requestLogs } = await verifyProjectAccess(user.id, id);

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const rows =
		requestLogs === RequestLogs.OFF
			? []
			: await sumBreakdown([id], AnalyticsDimension.ORIGIN, threshold, limit);

	const origins = rows.map((row) => ({ origin: row.key, count: row.count }));

	return c.json({ requestLogs, origins });
});

// ============================================================================
// GET /projects/{id}/analytics/status-codes
// ============================================================================

const getStatusCodesRoute = createRoute({
	method: "get",
	path: "/{id}/analytics/status-codes",
	request: {
		params: z.object({
			id: z.string(),
		}),
		query: z.object({
			timeRange: analyticsTimeRangeSchema,
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						requestLogs: requestLogsSchema,
						statusCodes: z.array(statusCodeBreakdownSchema),
					}),
				},
			},
			description: "Status code breakdown",
		},
	},
});

analyticsRoutes.openapi(getStatusCodesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.param();
	const { timeRange } = c.req.valid("query");

	const { requestLogs } = await verifyProjectAccess(user.id, id);

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	return c.json({
		requestLogs,
		statusCodes: await sumStatusCodes([id], threshold),
	});
});

export default analyticsRoutes;
