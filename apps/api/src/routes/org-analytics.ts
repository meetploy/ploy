import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	fillTimeSeriesWithZeros,
	generateHourlyBuckets,
	getTimeThreshold,
} from "@/lib/time.js";

import { db, ProjectStatus } from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";

export const orgAnalyticsRoutes = new OpenAPIHono<ServerTypes>();

/**
 * Verify user has access to the organization and get all project IDs
 */
async function verifyOrgAccessAndGetProjects(
	userId: string,
	orgId: string,
): Promise<string[]> {
	const userOrg = await db.query.userOrganization.findFirst({
		where: {
			userId,
			organizationId: orgId,
		},
	});

	if (!userOrg) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	const projects = await db.query.project.findMany({
		where: {
			organizationId: orgId,
			status: { ne: ProjectStatus.DELETED },
		},
		columns: { id: true },
	});

	return projects.map((p) => p.id);
}

// Schema for analytics time range
const analyticsTimeRangeSchema = z
	.enum(["6h", "24h", "7d", "30d"])
	.default("24h");

// Schema for analytics summary response
const analyticsSummarySchema = z.object({
	totalRequests: z.number(),
	uniqueVisitors: z.number(),
	pageviews: z.number(),
	errors: z.number(),
	totalBandwidth: z.string(),
	avgResponseTime: z.number().nullable(),
});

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
// GET /orgs/{orgId}/analytics/summary
// ============================================================================

const getOrgSummaryRoute = createRoute({
	method: "get",
	path: "/{orgId}/analytics/summary",
	request: {
		params: z.object({
			orgId: z.string(),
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
			description:
				"Organization-wide analytics summary for the specified time range",
		},
	},
});

orgAnalyticsRoutes.openapi(getOrgSummaryRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId } = c.req.param();
	const { timeRange } = c.req.valid("query");

	const projectIds = await verifyOrgAccessAndGetProjects(user.id, orgId);

	if (projectIds.length === 0) {
		return c.json({
			summary: {
				totalRequests: 0,
				uniqueVisitors: 0,
				pageviews: 0,
				errors: 0,
				totalBandwidth: "0",
				avgResponseTime: null,
			},
		});
	}

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	// Aggregate from hourly buckets across all projects
	const hourlyData = await db.query.projectAnalyticsHourly.findMany({
		where: {
			projectId: { in: projectIds },
			periodStart: { gte: threshold },
			processedAt: { isNotNull: true },
		},
	});

	const summary = hourlyData.reduce(
		(acc, hour) => ({
			totalRequests: acc.totalRequests + hour.totalRequests,
			uniqueVisitors: acc.uniqueVisitors + hour.uniqueVisitors,
			pageviews: acc.pageviews + hour.pageviews,
			errors: acc.errors + hour.errors,
			totalBandwidth:
				acc.totalBandwidth +
				BigInt(hour.totalRequestSize || 0) +
				BigInt(hour.totalResponseSize || 0),
			totalWallTime:
				acc.totalWallTime + (hour.avgWallTime || 0) * hour.totalRequests,
			requestCount: acc.requestCount + hour.totalRequests,
		}),
		{
			totalRequests: 0,
			uniqueVisitors: 0,
			pageviews: 0,
			errors: 0,
			totalBandwidth: BigInt(0),
			totalWallTime: 0,
			requestCount: 0,
		},
	);

	return c.json({
		summary: {
			totalRequests: summary.totalRequests,
			uniqueVisitors: summary.uniqueVisitors,
			pageviews: summary.pageviews,
			errors: summary.errors,
			totalBandwidth: summary.totalBandwidth.toString(),
			avgResponseTime:
				summary.requestCount > 0
					? summary.totalWallTime / summary.requestCount
					: null,
		},
	});
});

// ============================================================================
// GET /orgs/{orgId}/analytics/timeseries
// ============================================================================

const getOrgTimeSeriesRoute = createRoute({
	method: "get",
	path: "/{orgId}/analytics/timeseries",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		query: z.object({
			timeRange: analyticsTimeRangeSchema,
			metric: z.enum([
				"requests",
				"visitors",
				"pageviews",
				"errors",
				"bandwidth",
			]),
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
			description:
				"Organization-wide time series data for the specified metric",
		},
	},
});

orgAnalyticsRoutes.openapi(getOrgTimeSeriesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId } = c.req.param();
	const { timeRange, metric } = c.req.valid("query");

	const projectIds = await verifyOrgAccessAndGetProjects(user.id, orgId);

	// Generate all hourly buckets for the time range
	const buckets = generateHourlyBuckets(timeRange);

	if (projectIds.length === 0) {
		// Return empty time series with all buckets filled with zeros
		const data = buckets.map((timestamp) => ({ timestamp, value: 0 }));
		return c.json({ data });
	}

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const hourlyData = await db.query.projectAnalyticsHourly.findMany({
		where: {
			projectId: { in: projectIds },
			periodStart: { gte: threshold },
			processedAt: { isNotNull: true },
		},
		orderBy: { periodStart: "asc" },
	});

	// Group by hour (aggregate across all projects)
	const hourlyMap = new Map<string, { timestamp: string; value: number }>();

	for (const hour of hourlyData) {
		const hourKey = hour.periodStart.toISOString();
		const existing = hourlyMap.get(hourKey);

		let value: number;
		switch (metric) {
			case "requests":
				value = hour.totalRequests;
				break;
			case "visitors":
				value = hour.uniqueVisitors;
				break;
			case "pageviews":
				value = hour.pageviews;
				break;
			case "errors":
				value = hour.errors;
				break;
			case "bandwidth":
				value =
					Number(hour.totalRequestSize || 0) +
					Number(hour.totalResponseSize || 0);
				break;
		}

		if (existing) {
			existing.value += value;
		} else {
			hourlyMap.set(hourKey, { timestamp: hourKey, value });
		}
	}

	// Fill missing buckets with zeros
	const data = fillTimeSeriesWithZeros(buckets, hourlyMap);

	return c.json({ data });
});

// ============================================================================
// GET /orgs/{orgId}/analytics/top-paths
// ============================================================================

const getOrgTopPathsRoute = createRoute({
	method: "get",
	path: "/{orgId}/analytics/top-paths",
	request: {
		params: z.object({
			orgId: z.string(),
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
			description: "Organization-wide top paths by request count",
		},
	},
});

orgAnalyticsRoutes.openapi(getOrgTopPathsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId } = c.req.param();
	const { timeRange, limit } = c.req.valid("query");

	const projectIds = await verifyOrgAccessAndGetProjects(user.id, orgId);

	if (projectIds.length === 0) {
		return c.json({ paths: [] });
	}

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const hourlyData = await db.query.projectAnalyticsHourly.findMany({
		where: {
			projectId: { in: projectIds },
			periodStart: { gte: threshold },
			processedAt: { isNotNull: true },
		},
	});

	// Aggregate path breakdowns across all projects
	const pathCounts: Record<string, number> = {};
	for (const hour of hourlyData) {
		if (hour.pathBreakdown) {
			for (const [path, count] of Object.entries(
				hour.pathBreakdown as Record<string, number>,
			)) {
				pathCounts[path] = (pathCounts[path] || 0) + count;
			}
		}
	}

	const paths = Object.entries(pathCounts)
		.map(([path, count]) => ({ path, count }))
		.sort((a, b) => b.count - a.count)
		.slice(0, limit);

	return c.json({ paths });
});

// ============================================================================
// GET /orgs/{orgId}/analytics/top-origins
// ============================================================================

const getOrgTopOriginsRoute = createRoute({
	method: "get",
	path: "/{orgId}/analytics/top-origins",
	request: {
		params: z.object({
			orgId: z.string(),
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
			description: "Organization-wide top origins/referrers by request count",
		},
	},
});

orgAnalyticsRoutes.openapi(getOrgTopOriginsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId } = c.req.param();
	const { timeRange, limit } = c.req.valid("query");

	const projectIds = await verifyOrgAccessAndGetProjects(user.id, orgId);

	if (projectIds.length === 0) {
		return c.json({ origins: [] });
	}

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const hourlyData = await db.query.projectAnalyticsHourly.findMany({
		where: {
			projectId: { in: projectIds },
			periodStart: { gte: threshold },
			processedAt: { isNotNull: true },
		},
	});

	// Aggregate origin breakdowns across all projects
	const originCounts: Record<string, number> = {};
	for (const hour of hourlyData) {
		if (hour.originBreakdown) {
			for (const [origin, count] of Object.entries(
				hour.originBreakdown as Record<string, number>,
			)) {
				originCounts[origin] = (originCounts[origin] || 0) + count;
			}
		}
	}

	const origins = Object.entries(originCounts)
		.map(([origin, count]) => ({ origin, count }))
		.sort((a, b) => b.count - a.count)
		.slice(0, limit);

	return c.json({ origins });
});

// ============================================================================
// GET /orgs/{orgId}/analytics/status-codes
// ============================================================================

const getOrgStatusCodesRoute = createRoute({
	method: "get",
	path: "/{orgId}/analytics/status-codes",
	request: {
		params: z.object({
			orgId: z.string(),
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
			description: "Organization-wide status code breakdown",
		},
	},
});

orgAnalyticsRoutes.openapi(getOrgStatusCodesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId } = c.req.param();
	const { timeRange } = c.req.valid("query");

	const projectIds = await verifyOrgAccessAndGetProjects(user.id, orgId);

	if (projectIds.length === 0) {
		return c.json({ statusCodes: [] });
	}

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const hourlyData = await db.query.projectAnalyticsHourly.findMany({
		where: {
			projectId: { in: projectIds },
			periodStart: { gte: threshold },
			processedAt: { isNotNull: true },
		},
	});

	// Aggregate status code breakdowns across all projects
	const statusCodeCounts: Record<string, number> = {};
	for (const hour of hourlyData) {
		if (hour.statusCodeBreakdown) {
			for (const [statusCode, count] of Object.entries(
				hour.statusCodeBreakdown as Record<string, number>,
			)) {
				statusCodeCounts[statusCode] =
					(statusCodeCounts[statusCode] || 0) + count;
			}
		}
	}

	const statusCodes = Object.entries(statusCodeCounts)
		.map(([statusCode, count]) => ({ statusCode, count }))
		.sort((a, b) => a.statusCode.localeCompare(b.statusCode));

	return c.json({ statusCodes });
});

export default orgAnalyticsRoutes;
