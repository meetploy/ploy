import { describe, expect, test } from "vitest";

import { validatePloyConfig, type PloyConfig } from "./ploy-config.js";

function makeConfig(expression: string): PloyConfig {
	return {
		kind: "worker",
		cron: {
			HOURLY_CLEANUP: expression,
		},
	};
}

describe("validatePloyConfig cron expressions", () => {
	test.each([
		"* * * * *",
		"0 * * * *",
		"*/5 * * * *",
		"*/15 * * * *",
		"0 0 * * *",
		"0,5,10,15,20,25,30,35,40,45,50,55 * * * *",
		"0-30 * * * *",
		"0-30/5 * * * *",
		"0 0 1 1 *",
		"*/10 */2 * * 1-5",
		// 6-field expressions with a leading seconds field.
		"* * * * * *",
		"*/5 * * * * *",
		"0 * * * * *",
		"30 0 0 * * *",
		"0-30/10 * * * * *",
	])("accepts valid cron expression %j", (expression) => {
		expect(() => validatePloyConfig(makeConfig(expression))).not.toThrow();
	});

	test.each([
		"",
		"* * * *",
		"* * * * * * *",
		"abc * * * *",
		"60 * * * ?",
		"70 * * * * *",
	])("rejects invalid cron expression %j", (expression) => {
		expect(() => validatePloyConfig(makeConfig(expression))).toThrow(
			"Invalid cron expression",
		);
	});
});
