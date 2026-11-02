import { describe, expect, it } from "vitest";

import {
	formatBytes,
	formatMilliseconds,
	formatRevenueMinor,
} from "./analytics-format";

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

describe("formatRevenueMinor", () => {
	it.each([
		["900719925474099312", "USD", "USD 9,007,199,254,740,993.12"],
		["-12345", "USD", "USD −123.45"],
		["12345", "JPY", "JPY 12,345"],
		["12345", "KWD", "KWD 12.345"],
		["0", "EUR", "EUR 0.00"],
	])("formats %s minor units of %s exactly", (value, currency, expected) => {
		expect(formatRevenueMinor(value, currency)).toBe(expected);
	});
});
