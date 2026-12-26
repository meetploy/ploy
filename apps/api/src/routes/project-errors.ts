import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	analyticsTimeRangeSchema,
	requestLogsSchema,
} from "@/lib/analytics-hourly.js";
import { errorIssueSchema, readErrorIssues } from "@/lib/error-issues.js";
import { verifyProjectAccess } from "@/lib/project-access.js";
import {
	countedFailureHour,
	failureTimeSeries,
	readRecentFailures,
	recentFailureSchema,
	requestFailureSummarySchema,
	requestFailureTimeSeriesPointSchema,
	summarizeFailureHours,
} from "@/lib/request-failures.js";
import { generateHourlyBuckets, getTimeThreshold } from "@/lib/time.js";

import { db, RequestLogs } from "@meetploy/db";
import { readCountedHours } from "@meetploy/db/counted-requests";
import { resolveWorkerCpuLimitMs } from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

export const projectErrorsRoutes = new OpenAPIHono<ServerTypes>();

/** Deployments that served traffic this recently may have unaggregated logs. */
const RECENT_TRAFFIC_MS = 2 * 60 * 60 * 1000;

async function readFailureHours(projectId: string, since: Date) {
	return await db.query.projectAnalyticsHourly.findMany({
		columns: {
			periodStart: true,
			deploymentId: true,
			totalRequests: true,
			failedRequests: true,
			failedCpuLimit: true,
			failedMemoryLimit: true,
			failedException: true,
			failedTimeout: true,
			failedApplication: true,
			failedPlatform: true,
			liveLogErrors: true,
		},
		where: {
			projectId,
			periodStart: { gte: since },
			processedAt: { isNotNull: true },
		},
		orderBy: { periodStart: "asc" },
	});
}

/** Deployments whose newest logs the hourly rollup may not have counted yet. */
function recentDeploymentIds(
	hours: { periodStart: Date; deploymentId: string }[],
	latestDeploymentId: string | null | undefined,
): string[] {
	const recentSince = Date.now() - RECENT_TRAFFIC_MS;
	const ids = new Set(
		hours
			.filter((hour) => hour.periodStart.getTime() >= recentSince)
			.map((hour) => hour.deploymentId),
	);
	if (latestDeploymentId) {
		ids.add(latestDeploymentId);
	}
	return [...ids];
}

function requireUser(user: { id: string } | null | undefined) {
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	return user;
}

function requireThreshold(timeRange: string) {
	const threshold = getTimeThreshold(timeRange);
	if (!threshold) {
		throw new HTTPException(400, { message: "Invalid time range" });
	}
	return threshold;
}

const getErrorsRoute = createRoute({
	method: "get",
	path: "/{id}/errors",
	request: {
		params: z.object({ id: z.string() }),
		query: z.object({ timeRange: analyticsTimeRangeSchema }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						requestLogs: requestLogsSchema,
						summary: requestFailureSummarySchema,
						timeseries: z.array(requestFailureTimeSeriesPointSchema),
						plan: z.enum(["free", "pro", "enterprise"]),
						// CPU time one request may use before it is stopped; null when
						// unlimited.
						cpuLimitMs: z.number().nullable(),
					}),
				},
			},
			description:
				"Failed requests by cause, per hour and in total, for the time range",
		},
	},
});

projectErrorsRoutes.openapi(getErrorsRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const { id } = c.req.valid("param");
	const { timeRange } = c.req.valid("query");

	const access = await verifyProjectAccess(user.id, id);
	const threshold = requireThreshold(timeRange);

	const [logged, counted] = await Promise.all([
		readFailureHours(id, threshold),
		readCountedHours(db, [id], threshold),
	]);
	const hours = [...logged, ...counted.map(countedFailureHour)];
	const { requestLogs } = access;
	const plan = access.organizationPlan ?? "free";

	return c.json({
		requestLogs,
		summary: summarizeFailureHours(hours, requestLogs),
		timeseries: failureTimeSeries(
			generateHourlyBuckets(timeRange),
			hours,
			requestLogs,
		),
		plan,
		cpuLimitMs: resolveWorkerCpuLimitMs(plan, process.env) ?? null,
	});
});

const getRecentErrorsRoute = createRoute({
	method: "get",
	path: "/{id}/errors/recent",
	request: {
		params: z.object({ id: z.string() }),
		query: z.object({
			timeRange: analyticsTimeRangeSchema,
			limit: z.coerce.number().int().min(1).max(100).default(50),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						requestLogs: requestLogsSchema,
						failures: z.array(recentFailureSchema),
					}),
				},
			},
			description: "The most recent failed requests, newest first",
		},
	},
});

projectErrorsRoutes.openapi(getRecentErrorsRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const { id } = c.req.valid("param");
	const { timeRange, limit } = c.req.valid("query");

	const access = await verifyProjectAccess(user.id, id);
	const threshold = requireThreshold(timeRange);

	const { requestLogs } = access;
	if (requestLogs === RequestLogs.OFF) {
		return c.json({ requestLogs, failures: [] });
	}
	const hours = await readFailureHours(id, threshold);
	const failures = await readRecentFailures({
		hours,
		recentDeploymentIds: recentDeploymentIds(hours, access.latestDeploymentId),
		since: threshold,
		limit,
	});

	return c.json({ requestLogs, failures });
});

const getErrorIssuesRoute = createRoute({
	method: "get",
	path: "/{id}/errors/issues",
	request: {
		params: z.object({ id: z.string() }),
		query: z.object({ timeRange: analyticsTimeRangeSchema }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						requestLogs: requestLogsSchema,
						issues: z.array(errorIssueSchema),
						// Distinct request paths across all issues.
						pathCount: z.number().nullable(),
						// The newest error logs filled the read limit, so older
						// occurrences in the range are not counted.
						truncated: z.boolean(),
					}),
				},
			},
			description:
				"Errors the project's code threw or logged, grouped by stack trace, most recently seen first",
		},
	},
});

projectErrorsRoutes.openapi(getErrorIssuesRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const { id } = c.req.valid("param");
	const { timeRange } = c.req.valid("query");

	const access = await verifyProjectAccess(user.id, id);
	const threshold = requireThreshold(timeRange);

	const hours = await readFailureHours(id, threshold);
	const { requestLogs } = access;
	const result = await readErrorIssues({
		hours,
		recentDeploymentIds: recentDeploymentIds(hours, access.latestDeploymentId),
		since: threshold,
	});
	return c.json({
		requestLogs,
		...result,
		pathCount: requestLogs === RequestLogs.OFF ? null : result.pathCount,
	});
});

export default projectErrorsRoutes;
