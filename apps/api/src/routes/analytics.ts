import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { sumBreakdown } from "@/lib/analytics-breakdown.js";
import {
	analyticsMetricSchema,
	analyticsSummarySchema,
	analyticsTimeRangeSchema,
	analyticsTimeSeries,
	summarizeAnalyticsHours,
} from "@/lib/analytics-hourly.js";
import { verifyProjectAccess } from "@/lib/project-access.js";
import { generateHourlyBuckets, getTimeThreshold } from "@/lib/time.js";

import { AnalyticsDimension, db } from "@meetploy/db";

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

	await verifyProjectAccess(user.id, id);

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	// Aggregate from hourly buckets
	const hourlyData = await db.query.projectAnalyticsHourly.findMany({
		where: {
			projectId: id,
			periodStart: { gte: threshold },
			processedAt: { isNotNull: true },
		},
	});

	return c.json({ summary: summarizeAnalyticsHours(hourlyData) });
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

	await verifyProjectAccess(user.id, id);

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	// Generate all hourly buckets for the time range
	const buckets = generateHourlyBuckets(timeRange);

	const hourlyData = await db.query.projectAnalyticsHourly.findMany({
		where: {
			projectId: id,
			periodStart: { gte: threshold },
			processedAt: { isNotNull: true },
		},
		orderBy: { periodStart: "asc" },
	});

	const data = analyticsTimeSeries(buckets, hourlyData, metric);

	return c.json({ data });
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

	await verifyProjectAccess(user.id, id);

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const rows = await sumBreakdown(
		[id],
		AnalyticsDimension.PATH,
		threshold,
		limit,
	);

	const paths = rows.map((row) => ({ path: row.key, count: row.count }));

	return c.json({ paths });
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

	await verifyProjectAccess(user.id, id);

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const rows = await sumBreakdown(
		[id],
		AnalyticsDimension.ORIGIN,
		threshold,
		limit,
	);

	const origins = rows.map((row) => ({ origin: row.key, count: row.count }));

	return c.json({ origins });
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

	await verifyProjectAccess(user.id, id);

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const rows = await sumBreakdown(
		[id],
		AnalyticsDimension.STATUS_CODE,
		threshold,
	);

	const statusCodes = rows
		.map((row) => ({ statusCode: row.key, count: row.count }))
		.sort((a, b) => a.statusCode.localeCompare(b.statusCode));

	return c.json({ statusCodes });
});

export default analyticsRoutes;
