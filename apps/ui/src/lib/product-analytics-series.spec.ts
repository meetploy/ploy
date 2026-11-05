import { describe, expect, it } from "vitest";

import { productAnalyticsSeries } from "./product-analytics-series";

describe("productAnalyticsSeries", () => {
	it("fills missing UTC hours without inventing actors or repeating previous activity", () => {
		const points = [
			{
				timestamp: "2026-10-01T01:00:00.000Z",
				events: 4,
				anonymousActors: 2,
				identifiedActors: 1,
				verifiedActors: 1,
			},
		];
		expect(
			productAnalyticsSeries(
				{ start: "2026-10-01T00:20:00.000Z", end: "2026-10-01T02:20:00.000Z" },
				points,
			),
		).toEqual([
			{
				timestamp: "2026-10-01T00:00:00.000Z",
				events: 0,
				anonymousActors: 0,
				identifiedActors: 0,
				verifiedActors: 0,
			},
			points[0],
			{
				timestamp: "2026-10-01T02:00:00.000Z",
				events: 0,
				anonymousActors: 0,
				identifiedActors: 0,
				verifiedActors: 0,
			},
		]);
	});
	it("sorts timestamps chronologically and excludes an end-aligned bucket", () => {
		expect(
			productAnalyticsSeries(
				{ start: "2026-10-01T00:00:00Z", end: "2026-10-01T02:00:00Z" },
				[],
			).map((point) => point.timestamp),
		).toEqual(["2026-10-01T00:00:00.000Z", "2026-10-01T01:00:00.000Z"]);
	});
	it("rejects invalid, inverted, and unbounded ranges", () => {
		for (const window of [
			{ start: "invalid", end: "invalid" },
			{ start: "2026-10-02", end: "2026-10-01" },
			{ start: "2026-01-01", end: "2026-11-01" },
		]) {
			expect(productAnalyticsSeries(window, [])).toEqual([]);
		}
	});
});
