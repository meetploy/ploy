import { z } from "zod";

import { db, RequestLogs } from "@meetploy/db";
import { readCountedHours } from "@meetploy/db/counted-requests";

import type { tables } from "@meetploy/db";
import type { CountedHour } from "@meetploy/db/counted-requests";

type AnalyticsHour = Pick<
	typeof tables.projectAnalyticsHourly.$inferSelect,
	| "periodStart"
	| "totalRequests"
	| "uniqueVisitors"
	| "pageviews"
	| "errors"
	| "totalRequestSize"
	| "totalResponseSize"
	| "timedRequests"
	| "sumWallTime"
	| "sumCpuTime"
> & {
	/** Requests that were only counted; they have a CPU time but no wall time. */
	countedRequests?: number;
};

export const requestLogsSchema = z
	.enum(RequestLogs)
	.describe(
		"With `off`, requests are only counted. Whatever needs more than the counters is null, and a list of single requests, paths or origins is empty.",
	);

function analyticsHour(hour: CountedHour) {
	return {
		projectId: hour.projectId,
		deploymentId: hour.deploymentId,
		periodStart: hour.periodStart,
		totalRequests: hour.requests,
		countedRequests: hour.requests,
		uniqueVisitors: 0,
		pageviews: 0,
		errors: hour.statusClasses["5xx"],
		totalRequestSize: hour.requestBytes,
		totalResponseSize: hour.responseBytes,
		timedRequests: 0,
		sumWallTime: 0,
		sumCpuTime: hour.cpuTime,
	};
}

/** Every hour of these projects since a time, from the logs and the counters. */
export async function readAnalyticsHours(projectIds: string[], since: Date) {
	const [logged, counted] = await Promise.all([
		db.query.projectAnalyticsHourly.findMany({
			where: {
				projectId: { in: projectIds },
				periodStart: { gte: since },
				processedAt: { isNotNull: true },
			},
			orderBy: { periodStart: "asc" },
		}),
		readCountedHours(db, projectIds, since),
	]);
	return [...logged, ...counted.map(analyticsHour)];
}

export const analyticsTimeRangeSchema = z
	.enum(["6h", "24h", "7d", "30d"])
	.default("24h");

export const analyticsSummarySchema = z.object({
	totalRequests: z.number(),
	uniqueVisitors: z
		.number()
		.nullable()
		.describe(
			"Deprecated name: sum of per-deployment hourly visitor estimates, not distinct people across the selected range.",
		),

	pageviews: z.number().nullable(),
	errors: z.number(),
	// Request plus response body bytes, as a decimal string (may exceed 2^53).
	totalBandwidth: z.string(),
	// Bytes received in request bodies.
	totalRequestBytes: z.string(),
	// Bytes sent in response bodies.
	totalResponseBytes: z.string(),
	// Mean wall time of requests that reported timings, in milliseconds.
	avgResponseTime: z.number().nullable(),
	// Mean CPU time of requests that reported timings, in milliseconds.
	avgCpuTime: z.number().nullable(),
	// CPU time spent across all requests, in milliseconds.
	totalCpuTime: z.number(),
	// Wall time spent across all requests, in milliseconds.
	totalWallTime: z.number().nullable(),
});

export type AnalyticsSummary = z.infer<typeof analyticsSummarySchema>;

/**
 * `responseTime` is the mean wall time per request in each hour; `cpuTime` is
 * the total CPU time spent in each hour, both in milliseconds.
 */
export const analyticsMetricSchema = z.enum([
	"requests",
	"visitors",
	"pageviews",
	"errors",
	"bandwidth",
	"responseTime",
	"cpuTime",
]);

export type AnalyticsMetric = z.infer<typeof analyticsMetricSchema>;

export const EMPTY_ANALYTICS_SUMMARY: AnalyticsSummary = {
	totalRequests: 0,
	uniqueVisitors: 0,

	pageviews: 0,
	errors: 0,
	totalBandwidth: "0",
	totalRequestBytes: "0",
	totalResponseBytes: "0",
	avgResponseTime: null,
	avgCpuTime: null,
	totalCpuTime: 0,
	totalWallTime: 0,
};

const COUNTERS_LACK: ReadonlySet<AnalyticsMetric> = new Set([
	"visitors",
	"pageviews",
	"responseTime",
]);

/**
 * Hours of several projects, without the visits and response times of those
 * with request logs off. They may still have some from before the change.
 */
export function withoutVisitsOf<Hour extends AnalyticsHour>(
	projectIds: string[],
	hours: (Hour & { projectId: string })[],
): AnalyticsHour[] {
	return hours.map((hour) =>
		projectIds.includes(hour.projectId)
			? {
					...hour,
					uniqueVisitors: 0,
					pageviews: 0,
					timedRequests: 0,
					sumWallTime: 0,
					countedRequests: hour.countedRequests ?? hour.timedRequests,
				}
			: hour,
	);
}

/** The summary of projects whose request logs are all off. */
export function countedSummary(summary: AnalyticsSummary): AnalyticsSummary {
	return {
		...summary,
		uniqueVisitors: null,
		pageviews: null,
		avgResponseTime: null,
		totalWallTime: null,
	};
}

/**
 * Sum hourly buckets (any mix of projects and deployments) into a summary.
 *
 * Averages divide by `timedRequests` rather than `totalRequests`: requests
 * logged before the runtime reported timings carry 0 for both, and counting
 * them would drag the mean towards zero.
 */
export function summarizeAnalyticsHours(
	hours: AnalyticsHour[],
): AnalyticsSummary {
	let totalRequests = 0;
	let uniqueVisitors = 0;
	let pageviews = 0;
	let errors = 0;
	let countedRequests = 0;
	let totalRequestBytes = BigInt(0);
	let totalResponseBytes = BigInt(0);
	let timedRequests = 0;
	let sumWallTime = 0;
	let sumCpuTime = 0;

	for (const hour of hours) {
		totalRequests += hour.totalRequests;
		uniqueVisitors += hour.uniqueVisitors;
		pageviews += hour.pageviews;
		errors += hour.errors;
		countedRequests += hour.countedRequests ?? 0;
		totalRequestBytes += BigInt(hour.totalRequestSize || 0);
		totalResponseBytes += BigInt(hour.totalResponseSize || 0);
		timedRequests += hour.timedRequests;
		sumWallTime += hour.sumWallTime;
		sumCpuTime += hour.sumCpuTime;
	}

	const cpuRequests = timedRequests + countedRequests;
	return {
		totalRequests,
		uniqueVisitors,
		pageviews,
		errors,
		totalBandwidth: (totalRequestBytes + totalResponseBytes).toString(),
		totalRequestBytes: totalRequestBytes.toString(),
		totalResponseBytes: totalResponseBytes.toString(),
		avgResponseTime: timedRequests > 0 ? sumWallTime / timedRequests : null,
		avgCpuTime: cpuRequests > 0 ? sumCpuTime / cpuRequests : null,
		totalCpuTime: sumCpuTime,
		totalWallTime: sumWallTime,
	};
}

/**
 * One value per hourly bucket for `metric`, summing across projects and
 * deployments and filling hours without traffic with 0. Empty if the metric is
 * not known because request logs are off.
 */
export function analyticsTimeSeries(
	buckets: string[],
	hours: AnalyticsHour[],
	metric: AnalyticsMetric,
	requestLogs: RequestLogs = RequestLogs.FULL,
): { timestamp: string; value: number }[] {
	if (requestLogs === RequestLogs.OFF && COUNTERS_LACK.has(metric)) {
		return [];
	}
	const byHour = new Map<string, AnalyticsHour[]>();
	for (const hour of hours) {
		const key = hour.periodStart.toISOString();
		const existing = byHour.get(key);
		if (existing) {
			existing.push(hour);
		} else {
			byHour.set(key, [hour]);
		}
	}

	return buckets.map((timestamp) => {
		const summary = summarizeAnalyticsHours(byHour.get(timestamp) ?? []);
		return { timestamp, value: metricValue(summary, metric) };
	});
}

function metricValue(summary: AnalyticsSummary, metric: AnalyticsMetric) {
	switch (metric) {
		case "requests":
			return summary.totalRequests;
		case "visitors":
			return summary.uniqueVisitors ?? 0;
		case "pageviews":
			return summary.pageviews ?? 0;
		case "errors":
			return summary.errors;
		case "bandwidth":
			return Number(summary.totalBandwidth);
		case "responseTime":
			return summary.avgResponseTime ?? 0;
		case "cpuTime":
			return summary.totalCpuTime;
	}
}
