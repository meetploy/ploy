import { describe, expect, test } from "vitest";

import {
	findForbiddenSqlStatement,
	isReadOnlySql,
	splitSqlStatements,
} from "./sql-statements.js";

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

	test("keeps a trigger body together", () => {
		const trigger = [
			"create trigger reserve_usage after insert on runs",
			"begin",
			"\tupdate usage_periods set reserved = reserved + 1 where id = new.usage_period_id;",
			"end",
		].join("\n");

		expect(splitSqlStatements(`${trigger};\nselect 1;`)).toEqual([
			trigger,
			"select 1",
		]);
	});

	test("keeps a trigger body with case expressions together", () => {
		const trigger = [
			"CREATE TRIGGER `usage_guard`",
			"BEFORE INSERT ON `runs`",
			"WHEN NEW.`usage_period_id` IS NOT NULL",
			"BEGIN",
			"\tSELECT CASE WHEN NOT EXISTS (",
			"\t\tSELECT 1 FROM `usage_periods` WHERE `id` = NEW.`usage_period_id`",
			"\t) THEN RAISE(ABORT, 'usage period does not belong to project') END;",
			"\tSELECT CASE WHEN NEW.`project_id` IS NULL",
			"\t\tTHEN RAISE(ABORT, 'project is required') END;",
			"END",
		].join("\n");

		expect(splitSqlStatements(`${trigger};`)).toEqual([trigger]);
	});

	test("splits statements surrounding a trigger", () => {
		const statements = splitSqlStatements(`
			create table runs (id integer primary key);--> statement-breakpoint
			create trigger a after insert on runs begin update runs set id = id; end;
			create trigger b after delete on runs begin update runs set id = id; end;
			insert into runs values (1);
		`);

		expect(statements).toHaveLength(4);
		expect(statements[1]).toContain("create trigger a");
		expect(statements[1]).toMatch(/end$/);
		expect(statements[2]).toContain("create trigger b");
		expect(statements[3]).toBe("insert into runs values (1)");
	});

	test("does not treat unrelated begin, case, or trigger words as a body", () => {
		expect(
			splitSqlStatements(
				"drop trigger a; create table t (`trigger` text, state text check (state in (select case when 1 then 'a' else 'b' end))); select 1;",
			),
		).toEqual([
			"drop trigger a",
			"create table t (`trigger` text, state text check (state in (select case when 1 then 'a' else 'b' end)))",
			"select 1",
		]);
	});

	test("ignores semicolons inside quoted identifiers", () => {
		expect(
			splitSqlStatements("select `semi;colon`, [semi;colon] from t; select 1;"),
		).toEqual(["select `semi;colon`, [semi;colon] from t", "select 1"]);
	});
});

describe("findForbiddenSqlStatement", () => {
	test.each([
		["ATTACH DATABASE '/data/other/default.db' AS v", "ATTACH"],
		["attach '/data/other/default.db' as v", "ATTACH"],
		["/* hi */ ATTACH ':memory:' AS v", "ATTACH"],
		["-- note\nATTACH ':memory:' AS v", "ATTACH"],
		["DETACH v", "DETACH"],
		["VACUUM INTO '/tmp/copy.db'", "VACUUM INTO"],
		["vacuum main into '/tmp/copy.db'", "VACUUM INTO"],
	])("rejects %s", (sql, keyword) => {
		expect(findForbiddenSqlStatement(sql)).toBe(keyword);
	});

	test.each([
		"SELECT * FROM notes",
		"INSERT INTO notes (body) VALUES ('please attach the file')",
		'SELECT "attach" FROM files',
		"SELECT [detach] FROM files",
		"SELECT 1 -- attach later",
		"SELECT 1 /* detach */",
		"VACUUM",
		"INSERT INTO notes (body) VALUES ('it''s attach time')",
	])("allows %s", (sql) => {
		expect(findForbiddenSqlStatement(sql)).toBeNull();
	});
});

describe("isReadOnlySql", () => {
	test.each([
		"select 1",
		"SELECT * FROM users WHERE name = 'DROP TABLE users'",
		"  -- note\n  select replace(name, 'a', 'b') from users",
		"values (1), (2)",
		"explain query plan delete from users",
		"with recent as (select * from users) select * from recent",
		"pragma table_info(users)",
		"PRAGMA main.index_list(users)",
		"select 1; select 2;",
		'select "update" from t',
	])("treats %s as a read", (sql) => {
		expect(isReadOnlySql(sql)).toBe(true);
	});

	test.each([
		"insert into users (id) values (1)",
		"update users set name = 'x'",
		"delete from users",
		"drop table users",
		"alter table users add column age integer",
		"create table t (id integer)",
		"replace into users (id) values (1)",
		"with old as (select id from users) delete from users where id in old",
		"with v as (select 1) replace into t select * from v",
		"pragma foreign_keys = on",
		"pragma user_version",
		"pragma journal_mode(wal)",
		"vacuum",
		"select 1; drop table users",
		"/* select */ delete from users",
		"",
		"-- only a comment",
	])("treats %s as a write", (sql) => {
		expect(isReadOnlySql(sql)).toBe(false);
	});
});
