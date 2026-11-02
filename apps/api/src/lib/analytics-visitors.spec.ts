import { describe, expect, it } from "vitest";

import { summarizeAnalyticsHours } from "./analytics-hourly.js";

function hour(
	periodStart: string,
	values: { pageviews: number; sessions: number; multiPageSessions: number },
) {
	return {
		periodStart: new Date(periodStart),
		totalRequests: 10,
		uniqueVisitors: 1,
		errors: 0,
		totalRequestSize: 0,
		totalResponseSize: 0,
		timedRequests: 0,
		sumWallTime: 0,
		sumCpuTime: 0,
		...values,
	};
}

describe("request analytics visitors and sessions", () => {
	it("separates traffic from pageviews, visitors and sessions", () => {
		const summary = summarizeAnalyticsHours([
			hour("2026-01-01T00:00:00Z", {
				pageviews: 3,
				sessions: 2,
				multiPageSessions: 0,
			}),
			// The first session's second pageview landed in the next hour.
			hour("2026-01-01T01:00:00Z", {
				pageviews: 2,
				sessions: 0,
				multiPageSessions: 1,
			}),
		]);
		expect(summary.totalRequests).toBe(20);
		expect(summary.pageviews).toBe(5);
		expect(summary.uniqueVisitors).toBe(2);
		expect(summary.sessions).toBe(2);
		expect(summary.bounceRate).toBe(0.5);
	});

	it("reports no bounce rate without sessions", () => {
		const summary = summarizeAnalyticsHours([
			hour("2026-01-01T00:00:00Z", {
				pageviews: 0,
				sessions: 0,
				multiPageSessions: 0,
			}),
		]);
		expect(summary.bounceRate).toBeNull();
	});
});
