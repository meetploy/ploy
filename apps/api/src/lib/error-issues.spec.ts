import { describe, expect, it } from "vitest";

import { issueHistogram } from "./error-issues.js";

describe("issueHistogram", () => {
	const since = new Date("2026-10-28T00:00:00.000Z");
	const now = new Date("2026-10-28T04:00:00.000Z");

	it("counts occurrences per equal slice of the range, oldest first", () => {
		expect(
			issueHistogram(
				[
					"2026-10-28T00:00:00.000Z",
					"2026-10-28T00:59:59.000Z",
					"2026-10-28T02:30:00.000Z",
				],
				since,
				now,
				4,
			),
		).toEqual([2, 0, 1, 0]);
	});

	it("clamps occurrences outside the range to its ends", () => {
		expect(
			issueHistogram(
				["2026-10-27T23:00:00.000Z", "2026-10-28T05:00:00.000Z"],
				since,
				now,
				4,
			),
		).toEqual([1, 0, 0, 1]);
	});
});
