import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { sumBreakdown } from "@/lib/analytics-breakdown.js";
import {
	analyticsMetricSchema,
	analyticsSummarySchema,
	analyticsTimeSeries,
	EMPTY_ANALYTICS_SUMMARY,
	summarizeAnalyticsHours,
} from "@/lib/analytics-hourly.js";
import { generateHourlyBuckets, getTimeThreshold } from "@/lib/time.js";

import { AnalyticsDimension, db, ProjectStatus } from "@meetploy/db";

import type { AnalyticsMetric } from "@/lib/analytics-hourly.js";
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

/**
 * Verify user has access to the organization and get all its projects
 */
async function verifyOrgAccessAndListProjects(
	userId: string,
	orgId: string,
): Promise<{ id: string; name: string }[]> {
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

	return await db.query.project.findMany({
		where: {
			organizationId: orgId,
			status: { ne: ProjectStatus.DELETED },
		},
		columns: { id: true, name: true },
		orderBy: { name: "asc" },
	});
}

// Schema for analytics time range
const analyticsTimeRangeSchema = z
	.enum(["6h", "24h", "7d", "30d"])
	.default("24h");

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
		return c.json({ summary: EMPTY_ANALYTICS_SUMMARY });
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

	return c.json({ summary: summarizeAnalyticsHours(hourlyData) });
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

	const data = analyticsTimeSeries(buckets, hourlyData, metric);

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

	const rows = await sumBreakdown(
		projectIds,
		AnalyticsDimension.PATH,
		threshold,
		limit,
	);

	const paths = rows.map((row) => ({ path: row.key, count: row.count }));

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

	const rows = await sumBreakdown(
		projectIds,
		AnalyticsDimension.ORIGIN,
		threshold,
		limit,
	);

	const origins = rows.map((row) => ({ origin: row.key, count: row.count }));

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

	const rows = await sumBreakdown(
		projectIds,
		AnalyticsDimension.STATUS_CODE,
		threshold,
	);

	const statusCodes = rows
		.map((row) => ({ statusCode: row.key, count: row.count }))
		.sort((a, b) => a.statusCode.localeCompare(b.statusCode));

	return c.json({ statusCodes });
});

// ============================================================================
// GET /orgs/{orgId}/analytics/projects
// ============================================================================

// Metrics worth comparing between projects. Visitors are left out: unique
// visitors are counted per deployment, so they cannot be summed across time.
const PROJECT_BREAKDOWN_METRICS = [
	"requests",
	"errors",
	"bandwidth",
	"cpuTime",
	"responseTime",
] as const satisfies readonly AnalyticsMetric[];

const projectBreakdownSchema = z.object({
	id: z.string(),
	name: z.string(),
	summary: analyticsSummarySchema,
	// One value per entry of `buckets`, per metric.
	series: z.object({
		requests: z.array(z.number()),
		errors: z.array(z.number()),
		bandwidth: z.array(z.number()),
		cpuTime: z.array(z.number()),
		responseTime: z.array(z.number()),
	}),
});

const getOrgProjectsBreakdownRoute = createRoute({
	method: "get",
	path: "/{orgId}/analytics/projects",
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
						buckets: z.array(z.string()),
						projects: z.array(projectBreakdownSchema),
					}),
				},
			},
			description:
				"Per-project totals and hourly time series for every project in the organization",
		},
	},
});

orgAnalyticsRoutes.openapi(getOrgProjectsBreakdownRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { orgId } = c.req.param();
	const { timeRange } = c.req.valid("query");

	const projects = await verifyOrgAccessAndListProjects(user.id, orgId);
	const buckets = generateHourlyBuckets(timeRange);

	if (projects.length === 0) {
		return c.json({ buckets, projects: [] });
	}

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const hourlyData = await db.query.projectAnalyticsHourly.findMany({
		where: {
			projectId: { in: projects.map((p) => p.id) },
			periodStart: { gte: threshold },
			processedAt: { isNotNull: true },
		},
		orderBy: { periodStart: "asc" },
	});

	const hoursByProject = new Map<string, typeof hourlyData>();
	for (const hour of hourlyData) {
		const hours = hoursByProject.get(hour.projectId);
		if (hours) {
			hours.push(hour);
		} else {
			hoursByProject.set(hour.projectId, [hour]);
		}
	}

	const breakdown = projects.map((project) => {
		const hours = hoursByProject.get(project.id) ?? [];
		const series = Object.fromEntries(
			PROJECT_BREAKDOWN_METRICS.map((metric) => [
				metric,
				analyticsTimeSeries(buckets, hours, metric).map((point) => point.value),
			]),
		) as Record<(typeof PROJECT_BREAKDOWN_METRICS)[number], number[]>;
		return {
			id: project.id,
			name: project.name,
			summary: summarizeAnalyticsHours(hours),
			series,
		};
	});

	return c.json({ buckets, projects: breakdown });
});

export default orgAnalyticsRoutes;
