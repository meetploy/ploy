import { describe, expect, it } from "vitest";

import { isDatabaseUnavailableError, isUndefinedTableError } from "./errors.js";

describe("isDatabaseUnavailableError", () => {
	it("detects the pg-pool connect timeout", () => {
		expect(
			isDatabaseUnavailableError(
				new Error("timeout exceeded when trying to connect"),
			),
		).toBe(true);
	});

	it("looks through the drizzle query wrapper", () => {
		const wrapped = new Error(
			'Failed query: select "workflow_execution"."id"',
			{
				cause: new Error("timeout exceeded when trying to connect"),
			},
		);

		expect(isDatabaseUnavailableError(wrapped)).toBe(true);
	});

	it("detects driver error codes", () => {
		const refused = Object.assign(new Error("connect failed"), {
			code: "ECONNREFUSED",
		});
		const tooManyClients = Object.assign(new Error("sorry"), {
			code: "53300",
		});

		expect(isDatabaseUnavailableError(refused)).toBe(true);
		expect(isDatabaseUnavailableError(tooManyClients)).toBe(true);
	});

	it("looks inside aggregate errors", () => {
		const aggregate = new AggregateError([
			new Error("something else"),
			new Error("Connection terminated unexpectedly"),
		]);

		expect(isDatabaseUnavailableError(aggregate)).toBe(true);
	});

	it("ignores application level failures", () => {
		expect(
			isDatabaseUnavailableError(new Error("Missing deployment host")),
		).toBe(false);
		expect(
			isDatabaseUnavailableError(
				Object.assign(new Error("duplicate key value"), { code: "23505" }),
			),
		).toBe(false);
		expect(isDatabaseUnavailableError("nope")).toBe(false);
		expect(isDatabaseUnavailableError(undefined)).toBe(false);
	});

	it("terminates on cyclic cause chains", () => {
		const a = new Error("a");
		const b = new Error("b", { cause: a });
		(a as Error & { cause?: unknown }).cause = b;

		expect(isDatabaseUnavailableError(a)).toBe(false);
	});
});

describe("isUndefinedTableError", () => {
	it("finds PostgreSQL's code behind Drizzle's wrapper, and only that one", () => {
		const wrapped = (code: string) =>
			new Error("Failed query", {
				cause: Object.assign(new Error("driver"), { code }),
			});
		expect(isUndefinedTableError(wrapped("42P01"))).toBe(true);
		expect(isUndefinedTableError(wrapped("42703"))).toBe(false);
		expect(isUndefinedTableError(undefined)).toBe(false);
	});
});
