import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { sumBreakdown, sumStatusCodes } from "@/lib/analytics-breakdown.js";
import {
	analyticsMetricSchema,
	analyticsSummarySchema,
	analyticsTimeSeries,
	countedSummary,
	EMPTY_ANALYTICS_SUMMARY,
	readAnalyticsHours,
	requestLogsSchema,
	summarizeAnalyticsHours,
	withoutVisitsOf,
} from "@/lib/analytics-hourly.js";
import { generateHourlyBuckets, getTimeThreshold } from "@/lib/time.js";

import {
	AnalyticsDimension,
	db,
	ProjectStatus,
	RequestLogs,
} from "@meetploy/db";
import { projectLogsOff } from "@meetploy/db/anonymous-rows";

import type { AnalyticsMetric } from "@/lib/analytics-hourly.js";
import type { ServerTypes } from "@/vars.js";

export const orgAnalyticsRoutes = new OpenAPIHono<ServerTypes>();

/**
 * Verify user has access to the organization and get all its projects
 */
async function verifyOrgAccessAndListProjects(userId: string, orgId: string) {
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
		columns: { id: true, name: true, requestLogs: true },
		orderBy: { name: "asc" },
	});
}

/** Their ids, and what an answer about all of them has to say. */
async function verifyOrgAccessAndGetProjects(userId: string, orgId: string) {
	const projects = await verifyOrgAccessAndListProjects(userId, orgId);
	const off = projects
		.filter((project) => projectLogsOff(project))
		.map(({ id, name }) => ({ id, name }));
	const requestLogs =
		off.length > 0 && off.length === projects.length
			? RequestLogs.OFF
			: RequestLogs.FULL;
	return {
		projectIds: projects.map((project) => project.id),
		loggedProjectIds: projects
			.filter((project) => !projectLogsOff(project))
			.map((project) => project.id),
		scope: { requestLogs, projectsWithoutRequestLogs: off },
	};
}

const requestLogsScope = {
	requestLogs: requestLogsSchema,
	projectsWithoutRequestLogs: z
		.array(z.object({ id: z.string(), name: z.string() }))
		.openapi({
			description:
				"Projects whose requests are only counted. Visitors, pageviews, response times, paths and origins do not include them.",
		}),
};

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
						...requestLogsScope,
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

	const { projectIds, scope } = await verifyOrgAccessAndGetProjects(
		user.id,
		orgId,
	);

	if (projectIds.length === 0) {
		return c.json({ ...scope, summary: EMPTY_ANALYTICS_SUMMARY });
	}

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const hours = withoutVisitsOf(
		scope.projectsWithoutRequestLogs.map((project) => project.id),
		await readAnalyticsHours(projectIds, threshold),
	);

	const summary = summarizeAnalyticsHours(hours);
	return c.json({
		...scope,
		summary:
			scope.requestLogs === RequestLogs.OFF ? countedSummary(summary) : summary,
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
			metric: analyticsMetricSchema,
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						...requestLogsScope,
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

	const { projectIds, scope } = await verifyOrgAccessAndGetProjects(
		user.id,
		orgId,
	);

	// Generate all hourly buckets for the time range
	const buckets = generateHourlyBuckets(timeRange);

	if (projectIds.length === 0) {
		// Return empty time series with all buckets filled with zeros
		const data = buckets.map((timestamp) => ({ timestamp, value: 0 }));
		return c.json({ ...scope, data });
	}

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const hours = withoutVisitsOf(
		scope.projectsWithoutRequestLogs.map((project) => project.id),
		await readAnalyticsHours(projectIds, threshold),
	);

	const data = analyticsTimeSeries(buckets, hours, metric, scope.requestLogs);

	return c.json({ ...scope, data });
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
						...requestLogsScope,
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

	const { projectIds, loggedProjectIds, scope } =
		await verifyOrgAccessAndGetProjects(user.id, orgId);

	if (projectIds.length === 0) {
		return c.json({ ...scope, paths: [] });
	}

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const rows = await sumBreakdown(
		loggedProjectIds,
		AnalyticsDimension.PATH,
		threshold,
		limit,
	);

	const paths = rows.map((row) => ({ path: row.key, count: row.count }));

	return c.json({ ...scope, paths });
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
						...requestLogsScope,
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

	const { projectIds, loggedProjectIds, scope } =
		await verifyOrgAccessAndGetProjects(user.id, orgId);

	if (projectIds.length === 0) {
		return c.json({ ...scope, origins: [] });
	}

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	const rows = await sumBreakdown(
		loggedProjectIds,
		AnalyticsDimension.ORIGIN,
		threshold,
		limit,
	);

	const origins = rows.map((row) => ({ origin: row.key, count: row.count }));

	return c.json({ ...scope, origins });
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
						...requestLogsScope,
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

	const { projectIds, scope } = await verifyOrgAccessAndGetProjects(
		user.id,
		orgId,
	);

	if (projectIds.length === 0) {
		return c.json({ ...scope, statusCodes: [] });
	}

	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}

	return c.json({
		...scope,
		statusCodes: await sumStatusCodes(projectIds, threshold),
	});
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
	requestLogs: requestLogsSchema,
	summary: analyticsSummarySchema,
	// One value per entry of `buckets`, per metric. `responseTime` is empty if
	// request logs are off.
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

	const hourlyData = await readAnalyticsHours(
		projects.map((project) => project.id),
		threshold,
	);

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
		const { requestLogs } = project;
		const summary = summarizeAnalyticsHours(hours);
		const series = Object.fromEntries(
			PROJECT_BREAKDOWN_METRICS.map((metric) => [
				metric,
				analyticsTimeSeries(buckets, hours, metric, requestLogs).map(
					(point) => point.value,
				),
			]),
		) as Record<(typeof PROJECT_BREAKDOWN_METRICS)[number], number[]>;
		return {
			id: project.id,
			name: project.name,
			requestLogs,
			summary:
				requestLogs === RequestLogs.OFF ? countedSummary(summary) : summary,
			series,
		};
	});

	return c.json({ buckets, projects: breakdown });
});

export default orgAnalyticsRoutes;
