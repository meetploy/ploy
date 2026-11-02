import { describe, expect, it } from "vitest";

import {
	analyticsSummarySchema,
	summarizeAnalyticsHours,
} from "./analytics-hourly.js";

function visitorHour(periodStart: string) {
	return {
		periodStart: new Date(periodStart),
		totalRequests: 1,
		uniqueVisitors: 1,
		pageviews: 1,
		errors: 0,
		totalRequestSize: 0,
		totalResponseSize: 0,
		timedRequests: 0,
		sumWallTime: 0,
		sumCpuTime: 0,
	};
}

export const visitorDefinitionTests =
	describe("request analytics visitor compatibility", () => {
		it("preserves legacy sums but documents that they are not distinct humans", () => {
			const summary = summarizeAnalyticsHours([
				visitorHour("2026-01-01T00:00:00Z"),
				visitorHour("2026-01-01T01:00:00Z"),
			]);
			expect(summary.uniqueVisitors).toBe(2);
			expect(analyticsSummarySchema.shape.uniqueVisitors.description).toContain(
				"not distinct people",
			);
			expect(analyticsSummarySchema.shape.uniqueVisitors.description).toContain(
				"per-deployment hourly",
			);
		});
	});
