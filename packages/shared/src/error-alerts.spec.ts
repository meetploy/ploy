import { describe, expect, test } from "vitest";

import {
	errorAlertDay,
	errorAlertDayResetsAt,
	errorAlertStackText,
	globContains,
	matchErrorAlertIgnoreRule,
} from "./error-alerts.js";

const issue = {
	type: "TypeError",
	value: "Cannot read properties of undefined (reading 'id')",
	context: "Checkout failed:",
	path: "/api/checkout",
	frames: [
		{ function: "readUser", file: "src/user.ts", line: 10, column: 5 },
		{ function: null, file: "index.js", line: 3, column: 1 },
	],
};

describe("globContains", () => {
	test.each([
		["ResizeObserver loop limit exceeded", "resizeobserver", true],
		["ResizeObserver loop limit exceeded", "Resize*exceeded", true],
		["ResizeObserver loop limit exceeded", "loop ? limit", false],
		["ResizeObserver loop limit exceeded", "loop?limit", true],
		["abc", "", true],
		["abc", "*", true],
		["abc", "abcd", false],
		["/health", "/health", true],
		["/api/health", "/api/*/x", false],
	])("%s contains %s: %s", (text, pattern, expected) => {
		expect(globContains(text, pattern)).toBe(expected);
	});

	test("stays fast on inputs that make backtracking regexes explode", () => {
		const text = "a".repeat(4000);
		const pattern = `${"*a".repeat(90)}b`;
		const started = performance.now();
		expect(globContains(text, pattern)).toBe(false);
		expect(performance.now() - started).toBeLessThan(500);
	});
});

describe("matchErrorAlertIgnoreRule", () => {
	test("matches the message with its type and context", () => {
		expect(
			matchErrorAlertIgnoreRule(issue, [
				{ field: "message", pattern: "checkout failed: typeerror" },
			]),
		).toEqual({ field: "message", pattern: "checkout failed: typeerror" });
	});

	test("matches the stack and the path", () => {
		expect(
			matchErrorAlertIgnoreRule(issue, [
				{ field: "stack", pattern: "at readUser (src/user.ts*" },
			]),
		).not.toBeNull();
		expect(
			matchErrorAlertIgnoreRule(issue, [{ field: "path", pattern: "/api/*" }]),
		).not.toBeNull();
	});

	test("ignores blank patterns and fields that do not match", () => {
		expect(
			matchErrorAlertIgnoreRule(issue, [
				{ field: "message", pattern: "   " },
				{ field: "path", pattern: "/health" },
				{ field: "message", pattern: "src/user.ts" },
			]),
		).toBeNull();
	});

	test("a missing path never matches", () => {
		expect(
			matchErrorAlertIgnoreRule({ ...issue, path: null }, [
				{ field: "path", pattern: "/" },
			]),
		).toBeNull();
	});
});

test("errorAlertStackText renders frames like a V8 stack", () => {
	expect(errorAlertStackText(issue.frames)).toBe(
		"at readUser (src/user.ts:10:5)\nat index.js:3:1",
	);
});

test("the daily limit counts UTC days", () => {
	const late = new Date("2026-11-24T23:59:59.000Z");
	expect(errorAlertDay(late)).toBe("2026-11-24");
	expect(errorAlertDayResetsAt(late).toISOString()).toBe(
		"2026-11-25T00:00:00.000Z",
	);
});
