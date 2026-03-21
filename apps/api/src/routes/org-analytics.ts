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

async function getOrganizationDeploymentIds(
	projectIds: string[],
): Promise<string[]> {
	if (projectIds.length === 0) {
		return [];
	}

	const deployments = await db.query.deployment.findMany({
		where: {
			projectId: { in: projectIds },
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
	const deploymentIds = await getOrganizationDeploymentIds(projectIds);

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
	const deploymentIds = await getOrganizationDeploymentIds(projectIds);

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

	const hourlyData = deploymentIds.length
		? await getAnalyticsTimeSeries({
				deploymentIds,
				since: threshold,
			})
		: [];

	// Group by hour (aggregate across all projects)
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
	const deploymentIds = await getOrganizationDeploymentIds(projectIds);

	if (deploymentIds.length === 0) {
		return c.json({ paths: [] });
	}

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const paths = (
		await getTopBreakdown({
			deploymentIds,
			since: threshold,
			column: "path",
			limit,
		})
	).map((entry) => ({ path: entry.value, count: entry.count }));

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
	const deploymentIds = await getOrganizationDeploymentIds(projectIds);

	if (deploymentIds.length === 0) {
		return c.json({ origins: [] });
	}

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const origins = (
		await getTopBreakdown({
			deploymentIds,
			since: threshold,
			column: "origin",
			limit,
		})
	).map((entry) => ({ origin: entry.value, count: entry.count }));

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
	const deploymentIds = await getOrganizationDeploymentIds(projectIds);

	if (deploymentIds.length === 0) {
		return c.json({ statusCodes: [] });
	}

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const statusCodes = (
		await getStatusCodeBreakdown({
			deploymentIds,
			since: threshold,
		})
	).map((entry) => ({ statusCode: entry.code, count: entry.count }));

	return c.json({ statusCodes });
});

export default orgAnalyticsRoutes;
