import { describe, expect, it } from "vitest";

import { formatBytes, formatMilliseconds } from "./analytics-format";

describe("formatMilliseconds", () => {
	it.each([
		[null, "N/A"],
		[0, "0ms"],
		[0.4, "<1ms"],
		[42.4, "42ms"],
		[1250, "1.25s"],
		[90_000, "1.5m"],
		[12_240_000, "3.4h"],
	])("formats %j as %s", (ms, expected) => {
		expect(formatMilliseconds(ms)).toBe(expected);
	});
});

describe("formatBytes", () => {
	it("formats bytes with binary units", () => {
		expect(formatBytes(0)).toBe("0 B");
		expect(formatBytes(1536)).toBe("1.50 KB");
	});
});
