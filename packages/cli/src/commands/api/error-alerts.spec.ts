import { describe, expect, test } from "vitest";

import { filterHistory, parseIgnoreRule } from "./error-alerts.js";

describe("parseIgnoreRule", () => {
	test("splits on the first colon so patterns may contain colons", () => {
		expect(parseIgnoreRule("message:TypeError: fetch*")).toEqual({
			field: "message",
			pattern: "TypeError: fetch*",
		});
		expect(parseIgnoreRule("path:/health*")).toEqual({
			field: "path",
			pattern: "/health*",
		});
	});

	test.each(["ResizeObserver", "body:x", "message:", "stack:   "])(
		"rejects %s",
		(value) => {
			expect(() => parseIgnoreRule(value)).toThrow("Invalid ignore rule");
		},
	);
});

describe("filterHistory", () => {
	const issue = (id: string, source: "worker" | "cron") => ({
		id,
		fingerprint: id,
		type: null,
		value: id,
		context: null,
		culprit: null,
		path: null,
		source,
		detectedAt: "2026-11-26T00:00:00.000Z",
		firstSeenAt: "2026-11-26T00:00:00.000Z",
		lastSeenAt: "2026-11-26T00:00:00.000Z",
		status: "sent" as const,
		ignoredBy: null,
		sentAt: null,
	});
	const history = { issues: [issue("a", "worker"), issue("b", "cron")] };

	test("keeps only the issues of the source asked for", () => {
		expect(
			filterHistory(history, "cron").issues.map((item) => item.id),
		).toEqual(["b"]);
		expect(filterHistory(history)).toBe(history);
	});
});
