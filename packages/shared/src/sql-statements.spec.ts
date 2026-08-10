import { describe, expect, test } from "vitest";

import { splitSqlStatements } from "./sql-statements.js";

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
			'/* block; comment; */\n\t\t\t\tinsert into test values ("semi;colon")',
		]);
	});
});
