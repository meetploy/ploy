import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	fillTimeSeriesWithZeros,
	generateHourlyBuckets,
	getTimeThreshold,
} from "@/lib/time.js";

import {
	getAnalyticsSummary,
	getAnalyticsTimeSeries,
	getStatusCodeBreakdown,
	getTopBreakdown,
} from "@meetploy/clickhouse";
import { db, ProjectStatus } from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";

export const analyticsRoutes = new OpenAPIHono<ServerTypes>();

/**
 * Verify user has access to the project
 */
async function verifyProjectAccess(
	userId: string,
	projectId: string,
): Promise<{ projectId: string; organizationId: string }> {
	const userOrgs = await db.query.userOrganization.findMany({
		where: { userId },
		with: { organization: true },
	});

	const orgIds = userOrgs
		.filter(
			(
				uo,
			): uo is typeof uo & {
				organization: NonNullable<typeof uo.organization>;
			} => uo.organization !== null,
		)
		.map((uo) => uo.organization.id);

	const project = await db.query.project.findFirst({
		where: {
			id: projectId,
			organizationId: { in: orgIds },
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, { message: "Project not found" });
	}

	return { projectId: project.id, organizationId: project.organizationId };
}

async function getProjectDeploymentIds(projectId: string): Promise<string[]> {
	const deployments = await db.query.deployment.findMany({
		where: {
			projectId,
		},
		columns: {
			id: true,
		},
	});

	return deployments.map((deployment) => deployment.id);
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
	const deploymentIds = await getProjectDeploymentIds(id);

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const summary = deploymentIds.length
		? await getAnalyticsSummary({
				deploymentIds,
				since: threshold,
			})
		: {
				totalRequests: 0,
				uniqueVisitors: 0,
				pageviews: 0,
				errors: 0,
				requestErrors: 0,
				liveLogErrors: 0,
				totalRequestSize: 0,
				totalResponseSize: 0,
				avgWallTime: null,
				maxWallTime: null,
			};

	return c.json({
		summary: {
			totalRequests: summary.totalRequests,
			uniqueVisitors: summary.uniqueVisitors,
			pageviews: summary.pageviews,
			errors: summary.errors,
			totalBandwidth: String(
				summary.totalRequestSize + summary.totalResponseSize,
			),
			avgResponseTime: summary.avgWallTime,
		},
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
	const deploymentIds = await getProjectDeploymentIds(id);

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	// Generate all hourly buckets for the time range
	const buckets = generateHourlyBuckets(timeRange);

	const hourlyData = deploymentIds.length
		? await getAnalyticsTimeSeries({
				deploymentIds,
				since: threshold,
			})
		: [];

	// Group by hour (aggregate across deployments)
	const hourlyMap = new Map<string, { timestamp: string; value: number }>();

	for (const hour of hourlyData) {
		const hourKey = hour.periodStart;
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
				value = hour.totalRequestSize + hour.totalResponseSize;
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
	const deploymentIds = await getProjectDeploymentIds(id);

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const paths = deploymentIds.length
		? (
				await getTopBreakdown({
					deploymentIds,
					since: threshold,
					column: "path",
					limit,
				})
			).map((entry) => ({ path: entry.value, count: entry.count }))
		: [];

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
	const deploymentIds = await getProjectDeploymentIds(id);

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const origins = deploymentIds.length
		? (
				await getTopBreakdown({
					deploymentIds,
					since: threshold,
					column: "origin",
					limit,
				})
			).map((entry) => ({ origin: entry.value, count: entry.count }))
		: [];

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
	const deploymentIds = await getProjectDeploymentIds(id);

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const statusCodes = deploymentIds.length
		? (
				await getStatusCodeBreakdown({
					deploymentIds,
					since: threshold,
				})
			).map((entry) => ({ statusCode: entry.code, count: entry.count }))
		: [];

	return c.json({ statusCodes });
});

export default analyticsRoutes;
