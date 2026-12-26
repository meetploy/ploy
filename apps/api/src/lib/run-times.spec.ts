import { expect, test } from "vitest";

import { runDurationMs } from "./run-times.js";

const time = (clock: string) => new Date(`2026-12-26T${clock}Z`);

test.each([
	["exact times", time("10:00:00.000"), time("10:00:01.500"), 1500],
	["an end on the hour", time("10:59:59.000"), time("11:00:00.000"), 1000],
	["the same full hour", time("10:00:00.000"), time("10:00:00.000"), null],
	["two full hours", time("10:00:00.000"), time("11:00:00.000"), null],
	["a run that goes on", time("10:00:01.000"), null, null],
	["a run that never started", null, time("10:00:01.000"), null],
])("the duration of %s", (_name, startedAt, completedAt, duration) => {
	expect(runDurationMs(startedAt, completedAt)).toBe(duration);
});
