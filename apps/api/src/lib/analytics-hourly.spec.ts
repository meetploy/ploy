import { describe, expect, it } from "vitest";

import {
	analyticsTimeSeries,
	EMPTY_ANALYTICS_SUMMARY,
	summarizeAnalyticsHours,
} from "./analytics-hourly.js";

const H1 = new Date("2026-03-01T10:00:00.000Z");
const H2 = new Date("2026-03-01T11:00:00.000Z");

function hour(
	periodStart: Date,
	values: Partial<Parameters<typeof summarizeAnalyticsHours>[0][number]> = {},
) {
	return {
		periodStart,
		totalRequests: 0,
		uniqueVisitors: 0,
		pageviews: 0,
		sessions: 0,
		multiPageSessions: 0,
		errors: 0,
		totalRequestSize: 0,
		totalResponseSize: 0,
		timedRequests: 0,
		sumWallTime: 0,
		sumCpuTime: 0,
		...values,
	};
}

describe("summarizeAnalyticsHours", () => {
	it("returns the empty summary for no buckets", () => {
		expect(summarizeAnalyticsHours([])).toEqual(EMPTY_ANALYTICS_SUMMARY);
	});

	it("sums counters and averages timings over timed requests only", () => {
		const summary = summarizeAnalyticsHours([
			// 10 requests from before the runtime reported timings.
			hour(H1, { totalRequests: 10, totalRequestSize: 100 }),
			hour(H1, {
				totalRequests: 4,
				errors: 1,
				totalResponseSize: 50,
				timedRequests: 4,
				sumWallTime: 400,
				sumCpuTime: 40,
			}),
			hour(H2, {
				totalRequests: 1,
				timedRequests: 1,
				sumWallTime: 100,
				sumCpuTime: 10,
			}),
		]);

		expect(summary).toEqual({
			totalRequests: 15,
			uniqueVisitors: 0,
			pageviews: 0,
			sessions: 0,
			bounceRate: null,
			errors: 1,
			totalBandwidth: "150",
			totalRequestBytes: "100",
			totalResponseBytes: "50",
			avgResponseTime: 100,
			avgCpuTime: 10,
			totalCpuTime: 50,
			totalWallTime: 500,
		});
	});

	it("reports no averages when no request carried timings", () => {
		const summary = summarizeAnalyticsHours([hour(H1, { totalRequests: 3 })]);

		expect(summary.avgResponseTime).toBeNull();
		expect(summary.avgCpuTime).toBeNull();
		expect(summary.totalCpuTime).toBe(0);
	});
});

describe("analyticsTimeSeries", () => {
	const hours = [
		hour(H1, {
			totalRequests: 2,
			timedRequests: 2,
			sumWallTime: 60,
			sumCpuTime: 8,
		}),
		hour(H1, {
			totalRequests: 1,
			timedRequests: 1,
			sumWallTime: 30,
			sumCpuTime: 4,
		}),
		hour(H2, { totalRequests: 5 }),
	];
	const buckets = [
		H1.toISOString(),
		H2.toISOString(),
		new Date("2026-03-01T12:00:00.000Z").toISOString(),
	];

	it("sums additive metrics across buckets in the same hour", () => {
		expect(
			analyticsTimeSeries(buckets, hours, "requests").map((p) => p.value),
		).toEqual([3, 5, 0]);
		expect(
			analyticsTimeSeries(buckets, hours, "cpuTime").map((p) => p.value),
		).toEqual([12, 0, 0]);
	});

	it("weights the hourly response time by timed requests", () => {
		expect(
			analyticsTimeSeries(buckets, hours, "responseTime").map((p) => p.value),
		).toEqual([30, 0, 0]);
	});
});
