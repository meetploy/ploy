import { describe, expect, test } from "vitest";

import { parseIgnoreRule } from "./error-alerts.js";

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
