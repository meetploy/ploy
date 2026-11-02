import { z } from "zod";

import type { tables } from "@meetploy/db";

type AnalyticsHour = Pick<
	typeof tables.projectAnalyticsHourly.$inferSelect,
	| "periodStart"
	| "totalRequests"
	| "uniqueVisitors"
	| "pageviews"
	| "sessions"
	| "multiPageSessions"
	| "errors"
	| "totalRequestSize"
	| "totalResponseSize"
	| "timedRequests"
	| "sumWallTime"
	| "sumCpuTime"
>;

export const analyticsTimeRangeSchema = z
	.enum(["6h", "24h", "7d", "30d"])
	.default("24h");

export const analyticsSummarySchema = z.object({
	totalRequests: z
		.number()
		.describe(
			"All requests: pageviews plus assets, API calls, prefetches, bots and service calls.",
		),
	uniqueVisitors: z
		.number()
		.describe(
			"Cookieless visitors: distinct per site per UTC day (daily-salted hash of IP and user agent), summed across days.",
		),
	pageviews: z
		.number()
		.describe(
			"HTML page navigations by browsers, excluding bots, prefetches, assets and API calls.",
		),
	sessions: z
		.number()
		.describe("Visits: runs of pageviews with no gap over 30 minutes."),
	bounceRate: z
		.number()
		.nullable()
		.describe("Share of sessions with a single pageview, from 0 to 1."),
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
	totalWallTime: z.number(),
});

export type AnalyticsSummary = z.infer<typeof analyticsSummarySchema>;

/**
 * `responseTime` is the mean wall time per request in each hour; `cpuTime` is
 * the total CPU time spent in each hour, both in milliseconds.
 */
export const analyticsMetricSchema = z.enum([
	"requests",
	"visitors",
	"sessions",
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
	sessions: 0,
	bounceRate: null,
	errors: 0,
	totalBandwidth: "0",
	totalRequestBytes: "0",
	totalResponseBytes: "0",
	avgResponseTime: null,
	avgCpuTime: null,
	totalCpuTime: 0,
	totalWallTime: 0,
};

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
	let totalRequestBytes = BigInt(0);
	let totalResponseBytes = BigInt(0);
	let timedRequests = 0;
	let sumWallTime = 0;
	let sumCpuTime = 0;
	let multiPageSessions = 0;
	const summary = { ...EMPTY_ANALYTICS_SUMMARY };

	for (const hour of hours) {
		summary.totalRequests += hour.totalRequests;
		summary.uniqueVisitors += hour.uniqueVisitors;
		summary.pageviews += hour.pageviews;
		summary.sessions += hour.sessions;
		multiPageSessions += hour.multiPageSessions;
		summary.errors += hour.errors;
		totalRequestBytes += BigInt(hour.totalRequestSize || 0);
		totalResponseBytes += BigInt(hour.totalResponseSize || 0);
		timedRequests += hour.timedRequests;
		sumWallTime += hour.sumWallTime;
		sumCpuTime += hour.sumCpuTime;
	}

	return {
		...summary,
		// A session's second pageview can land in a later hour than its start.
		bounceRate:
			summary.sessions > 0
				? Math.max(0, summary.sessions - multiPageSessions) / summary.sessions
				: null,
		totalBandwidth: (totalRequestBytes + totalResponseBytes).toString(),
		totalRequestBytes: totalRequestBytes.toString(),
		totalResponseBytes: totalResponseBytes.toString(),
		avgResponseTime: timedRequests > 0 ? sumWallTime / timedRequests : null,
		avgCpuTime: timedRequests > 0 ? sumCpuTime / timedRequests : null,
		totalCpuTime: sumCpuTime,
		totalWallTime: sumWallTime,
	};
}

/**
 * One value per hourly bucket for `metric`, summing across projects and
 * deployments and filling hours without traffic with 0.
 */
export function analyticsTimeSeries(
	buckets: string[],
	hours: AnalyticsHour[],
	metric: AnalyticsMetric,
): { timestamp: string; value: number }[] {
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
			return summary.uniqueVisitors;
		case "sessions":
			return summary.sessions;
		case "pageviews":
			return summary.pageviews;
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
