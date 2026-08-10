import { describe, expect, test } from "vitest";

import {
	DEFAULT_MAX_BATCH_STATEMENTS,
	DEFAULT_MAX_SQL_BOUND_PARAMS,
	DEFAULT_MAX_SQL_LENGTH_BYTES,
	DbLimitError,
	type DbLimits,
	type InvalidDbLimit,
	getDbLimits,
	validateBatch,
	validateStatement,
} from "./db-limits.js";

const TIGHT: DbLimits = {
	maxSqlLengthBytes: 100,
	maxSqlBoundParams: 5,
	maxBatchStatements: 3,
};

function params(count: number): unknown[] {
	return Array.from({ length: count }, (_, index) => index);
}

function statements(count: number): Array<{ query: string }> {
	return Array.from({ length: count }, () => ({ query: "SELECT 1" }));
}

describe("getDbLimits", () => {
	test("defaults match Cloudflare D1 (100 KB text, 100 params)", () => {
		expect(getDbLimits({})).toEqual({
			maxSqlLengthBytes: DEFAULT_MAX_SQL_LENGTH_BYTES,
			maxSqlBoundParams: DEFAULT_MAX_SQL_BOUND_PARAMS,
			maxBatchStatements: DEFAULT_MAX_BATCH_STATEMENTS,
		});
		expect(DEFAULT_MAX_SQL_LENGTH_BYTES).toBe(100 * 1024);
		expect(DEFAULT_MAX_SQL_BOUND_PARAMS).toBe(100);
		expect(DEFAULT_MAX_BATCH_STATEMENTS).toBe(100);
	});

	test("reads overrides from env", () => {
		expect(
			getDbLimits({
				DB_MAX_SQL_LENGTH_BYTES: "512",
				DB_MAX_SQL_BOUND_PARAMS: "7",
				DB_MAX_BATCH_STATEMENTS: "9",
			}),
		).toEqual({
			maxSqlLengthBytes: 512,
			maxSqlBoundParams: 7,
			maxBatchStatements: 9,
		});
	});

	test.each(["", "   ", "abc", "0", "-1", "NaN"])(
		"falls back to the default for invalid value %j instead of disabling the limit",
		(value) => {
			expect(getDbLimits({ DB_MAX_SQL_BOUND_PARAMS: value })).toMatchObject({
				maxSqlBoundParams: DEFAULT_MAX_SQL_BOUND_PARAMS,
			});
		},
	);

	test("reports values that were set but unusable", () => {
		const invalid: InvalidDbLimit[] = [];

		getDbLimits(
			{ DB_MAX_SQL_BOUND_PARAMS: "lots", DB_MAX_BATCH_STATEMENTS: "" },
			(entry) => invalid.push(entry),
		);

		expect(invalid).toEqual([
			{
				envVar: "DB_MAX_SQL_BOUND_PARAMS",
				value: "lots",
				fallback: DEFAULT_MAX_SQL_BOUND_PARAMS,
			},
		]);
	});
});

describe("validateStatement", () => {
	test("allows a statement exactly at the byte limit", () => {
		expect(() =>
			validateStatement("a".repeat(100), undefined, TIGHT),
		).not.toThrow();
	});

	test("rejects one byte over the limit", () => {
		expect(() => validateStatement("a".repeat(101), undefined, TIGHT)).toThrow(
			DbLimitError,
		);
		expect(() => validateStatement("a".repeat(101), undefined, TIGHT)).toThrow(
			/101 bytes exceeds DB_MAX_SQL_LENGTH_BYTES \(100\)/,
		);
	});

	test("counts UTF-8 bytes, not characters", () => {
		// 40 emoji = 40 characters but 160 bytes
		const query = "😀".repeat(40);
		expect(query.length).toBeLessThan(TIGHT.maxSqlLengthBytes);
		expect(() => validateStatement(query, undefined, TIGHT)).toThrow(
			/160 bytes exceeds/,
		);
	});

	test("allows params exactly at the limit", () => {
		expect(() => validateStatement("SELECT 1", params(5), TIGHT)).not.toThrow();
	});

	test("rejects one param over the limit", () => {
		expect(() => validateStatement("SELECT 1", params(6), TIGHT)).toThrow(
			/6 bound params exceeds DB_MAX_SQL_BOUND_PARAMS \(5\)/,
		);
	});

	test("allows missing and empty params", () => {
		expect(() => validateStatement("SELECT 1", undefined, TIGHT)).not.toThrow();
		expect(() => validateStatement("SELECT 1", [], TIGHT)).not.toThrow();
	});

	test("applies process env limits when none are passed", () => {
		expect(() =>
			validateStatement("SELECT 1", params(DEFAULT_MAX_SQL_BOUND_PARAMS)),
		).not.toThrow();
		expect(() =>
			validateStatement("SELECT 1", params(DEFAULT_MAX_SQL_BOUND_PARAMS + 1)),
		).toThrow(DbLimitError);
	});

	test("throws a DbLimitError that is a regular Error", () => {
		try {
			validateStatement("a".repeat(101), undefined, TIGHT);
			expect.unreachable("expected a DbLimitError");
		} catch (error) {
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).name).toBe("DbLimitError");
		}
	});
});

describe("validateBatch", () => {
	test("allows missing, empty and at-limit batches", () => {
		expect(() => validateBatch(undefined, TIGHT)).not.toThrow();
		expect(() => validateBatch([], TIGHT)).not.toThrow();
		expect(() => validateBatch(statements(3), TIGHT)).not.toThrow();
	});

	test("rejects one statement over the batch limit", () => {
		expect(() => validateBatch(statements(4), TIGHT)).toThrow(
			/Batch of 4 statements exceeds DB_MAX_BATCH_STATEMENTS \(3\)/,
		);
	});

	test("rejects a batch where a single statement is over the param limit", () => {
		expect(() =>
			validateBatch(
				[
					{ query: "SELECT 1" },
					{ query: "SELECT 2", params: params(6) },
					{ query: "SELECT 3" },
				],
				TIGHT,
			),
		).toThrow(/6 bound params exceeds DB_MAX_SQL_BOUND_PARAMS \(5\)/);
	});

	test("rejects a batch where a single statement is over the byte limit", () => {
		expect(() =>
			validateBatch(
				[{ query: "SELECT 1" }, { query: `SELECT '${"a".repeat(200)}'` }],
				TIGHT,
			),
		).toThrow(/exceeds DB_MAX_SQL_LENGTH_BYTES/);
	});

	test("allows a large batch under the default limits", () => {
		expect(() =>
			validateBatch(statements(DEFAULT_MAX_BATCH_STATEMENTS)),
		).not.toThrow();
		expect(() =>
			validateBatch(statements(DEFAULT_MAX_BATCH_STATEMENTS + 1)),
		).toThrow(DbLimitError);
	});
});
