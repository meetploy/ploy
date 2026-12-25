import { describe, expect, test } from "vitest";

import {
	cronMatchesDate,
	cronRunLimitMs,
	mostRecentTick,
	parseCronExpression,
} from "./cron.js";

test.each([
	["hosted", "free", 15],
	["hosted", "pro", 60],
	["hosted", "enterprise", 60],
	["hosted", "something new", 60],
	["hosted", null, 60],
	["hosted", undefined, 60],
	["self-hosted", "free", 60],
	["self-hosted", "pro", 60],
	["self-hosted", undefined, 60],
])(
	"on %s Ploy, a cron run on the plan %s may take %i minutes",
	(where, plan, minutes) => {
		const HOSTED = where === "hosted" ? "true" : undefined;

		expect(cronRunLimitMs(plan, { HOSTED })).toBe(minutes * 60_000);
	},
);

describe("parseCronExpression", () => {
	test("normalizes a 5-field expression to 6 fields pinned to second 0", () => {
		const fields = parseCronExpression("* * * * *");
		expect(fields).toHaveLength(6);
		expect([...fields[0].values]).toEqual([0]); // seconds pinned to 0
	});

	test("parses the leading seconds field of a 6-field expression", () => {
		const fields = parseCronExpression("*/15 * * * * *");
		expect(fields).toHaveLength(6);
		expect([...fields[0].values].sort((a, b) => a - b)).toEqual([
			0, 15, 30, 45,
		]);
	});

	test.each(["", "* * * *", "* * * * * * *"])(
		"rejects wrong field counts %j",
		(expr) => {
			expect(() => parseCronExpression(expr)).toThrow();
		},
	);

	test("rejects an out-of-range seconds field", () => {
		expect(() => parseCronExpression("70 * * * * *")).toThrow();
	});
});

describe("cronMatchesDate", () => {
	test("6-field schedule matches on the seconds boundary only", () => {
		const fields = parseCronExpression("*/5 * * * * *");
		// 2026-01-01T00:00:05Z — second 5 matches "*/5".
		expect(cronMatchesDate(fields, new Date("2026-01-01T00:00:05Z"))).toBe(
			true,
		);
		// second 7 does not match.
		expect(cronMatchesDate(fields, new Date("2026-01-01T00:00:07Z"))).toBe(
			false,
		);
	});

	test("5-field schedule fires at second 0 of the matching minute", () => {
		const fields = parseCronExpression("* * * * *");
		expect(cronMatchesDate(fields, new Date("2026-01-01T00:00:00Z"))).toBe(
			true,
		);
		expect(cronMatchesDate(fields, new Date("2026-01-01T00:00:30Z"))).toBe(
			false,
		);
	});
});

describe("mostRecentTick", () => {
	test("returns the matching tick when now lands exactly on it", () => {
		const fields = parseCronExpression("*/5 * * * * *");
		const now = new Date("2026-01-01T00:00:10Z");
		const tick = mostRecentTick(fields, now, 5);
		expect(tick?.toISOString()).toBe("2026-01-01T00:00:10.000Z");
	});

	test("recovers a tick the poller jittered past, within lookback", () => {
		const fields = parseCronExpression("*/5 * * * * *");
		// Poll fires at :12.400 — it skipped over the :10 tick. Lookback finds it.
		const now = new Date("2026-01-01T00:00:12.400Z");
		const tick = mostRecentTick(fields, now, 5);
		expect(tick?.toISOString()).toBe("2026-01-01T00:00:10.000Z");
	});

	test("returns null when no tick falls within the lookback window", () => {
		const fields = parseCronExpression("0 0 * * *"); // daily at midnight
		const now = new Date("2026-01-01T12:00:00Z");
		expect(mostRecentTick(fields, now, 5)).toBeNull();
	});

	test("a full-minute lookback finds a 5-field tick anywhere in its minute", () => {
		// Regression: a 5-field schedule is pinned to second 0, so a scheduler
		// that polls partway through the minute must use a >=60s lookback to
		// still fire the minute's tick (a 5s window would miss it).
		const fields = parseCronExpression("* * * * *");
		const now = new Date("2026-01-01T00:00:40Z"); // 40s into the minute
		expect(mostRecentTick(fields, now, 5)).toBeNull();
		expect(mostRecentTick(fields, now, 65)?.toISOString()).toBe(
			"2026-01-01T00:00:00.000Z",
		);
	});
});
