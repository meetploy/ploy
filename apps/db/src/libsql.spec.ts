import { describe, expect, test } from "vitest";

import { splitSqlStatements, toDbResult } from "./libsql.js";

describe("splitSqlStatements", () => {
	test("splits multiple statements", () => {
		expect(
			splitSqlStatements(
				"create table test (id integer primary key); insert into test values (1);",
			),
		).toEqual([
			"create table test (id integer primary key)",
			"insert into test values (1)",
		]);
	});

	test("ignores semicolons inside strings and comments", () => {
		expect(
			splitSqlStatements(`
				-- first statement;
				insert into test values ('semi;colon');
				/* block; comment; */
				insert into test values ("semi;colon");
			`),
		).toEqual([
			"-- first statement;\n\t\t\t\tinsert into test values ('semi;colon')",
			"/* block; comment; */\n\t\t\t\tinsert into test values (\"semi;colon\")",
		]);
	});
});

describe("toDbResult", () => {
	test("uses affected_row_count for rows_written", () => {
		expect(
			toDbResult({
				cols: [],
				rows: [],
				affected_row_count: 1,
				last_insert_rowid: "42",
				replication_index: null,
				rows_read: 0,
				rows_written: 3,
				query_duration_ms: 2,
			}),
		).toEqual({
			results: [],
			success: true,
			meta: {
				duration: 2,
				rows_read: 0,
				rows_written: 1,
			},
		});
	});
});
