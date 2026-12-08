import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { executeBasicPreparedQuery } from "./basic-query.js";
import { ReadOnlyViolationError, openReadOnlyDatabase } from "./read-only.js";

describe("executeBasicPreparedQuery", () => {
	let db: Database.Database;

	beforeEach(() => {
		db = new Database(":memory:");
		db.exec(
			"CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL); INSERT INTO users (name) VALUES ('a'), ('b');",
		);
	});

	afterEach(() => {
		db.close();
	});

	it("returns rows and write meta for INSERT … RETURNING", () => {
		const result = executeBasicPreparedQuery(
			db,
			"INSERT INTO users (name) VALUES (?), (?) RETURNING id, name",
			["c", "d"],
		);

		expect(result.results).toEqual([
			{ id: 3, name: "c" },
			{ id: 4, name: "d" },
		]);
		expect(result.meta).toMatchObject({
			rows_read: 2,
			rows_written: 2,
			changes: 2,
			last_row_id: 4,
			changed_db: true,
		});
	});

	it("returns rows for UPDATE and DELETE … RETURNING", () => {
		const updated = executeBasicPreparedQuery(
			db,
			"UPDATE users SET name = ? WHERE id = ? RETURNING *",
			["z", 1],
		);
		expect(updated.results).toEqual([{ id: 1, name: "z" }]);
		expect(updated.meta.changes).toBe(1);

		const deleted = executeBasicPreparedQuery(
			db,
			"DELETE FROM users RETURNING id",
		);
		expect(deleted.results).toEqual([{ id: 1 }, { id: 2 }]);
		expect(deleted.meta.rows_written).toBe(2);
	});

	it("returns rows for reads that do not start with SELECT", () => {
		expect(
			executeBasicPreparedQuery(
				db,
				"WITH named AS (SELECT name FROM users) SELECT name FROM named ORDER BY name",
			).results,
		).toEqual([{ name: "a" }, { name: "b" }]);

		expect(
			executeBasicPreparedQuery(
				db,
				"-- count users\nSELECT COUNT(*) AS n FROM users",
			).results,
		).toEqual([{ n: 2 }]);

		expect(
			executeBasicPreparedQuery(db, "VALUES (1, 'x')").results,
		).toHaveLength(1);
	});

	it("does not report a previous write as changes for a plain SELECT", () => {
		executeBasicPreparedQuery(db, "INSERT INTO users (name) VALUES ('c')");

		const result = executeBasicPreparedQuery(db, "SELECT * FROM users");

		expect(result.results).toHaveLength(3);
		expect(result.meta).toMatchObject({
			rows_read: 3,
			rows_written: 0,
			changes: 0,
			last_row_id: 0,
			changed_db: false,
		});
	});

	it("does not report a previous write for row-returning non-writes", () => {
		for (const query of [
			"PRAGMA journal_mode",
			"EXPLAIN INSERT INTO users (name) VALUES ('d')",
			"UPDATE users SET name = 'x' WHERE id = 99 RETURNING id",
		]) {
			executeBasicPreparedQuery(db, "INSERT INTO users (name) VALUES ('e')");
			const result = executeBasicPreparedQuery(db, query);
			expect(result.meta, query).toMatchObject({
				rows_written: 0,
				changes: 0,
				last_row_id: 0,
				changed_db: false,
			});
		}
	});

	it("excludes trigger writes from changes for writes with RETURNING", () => {
		db.exec(
			"CREATE TABLE audit (user_id INTEGER); CREATE TRIGGER users_audit AFTER INSERT ON users BEGIN INSERT INTO audit VALUES (new.id); INSERT INTO audit VALUES (new.id); END;",
		);

		const result = executeBasicPreparedQuery(
			db,
			"INSERT INTO users (name) VALUES ('c') RETURNING id",
		);

		expect(result.results).toEqual([{ id: 3 }]);
		expect(result.meta).toMatchObject({
			rows_written: 1,
			changes: 1,
			last_row_id: 3,
		});
	});

	it("reports changes for writes without RETURNING", () => {
		const result = executeBasicPreparedQuery(
			db,
			"INSERT INTO users (name) VALUES ('c')",
		);

		expect(result.results).toEqual([]);
		expect(result.meta).toMatchObject({
			rows_written: 1,
			changes: 1,
			last_row_id: 3,
			changed_db: true,
		});
	});

	it("refuses INSERT … RETURNING on a read-only connection", () => {
		const dir = mkdtempSync(join(tmpdir(), "ploy-db-basic-query-"));
		const path = join(dir, "default.db");
		const writable = new Database(path);
		writable.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)");
		const readOnly = openReadOnlyDatabase(path);
		try {
			expect(() =>
				executeBasicPreparedQuery(
					readOnly,
					"INSERT INTO users (name) VALUES ('x') RETURNING id",
				),
			).toThrow(ReadOnlyViolationError);
			expect(() =>
				executeBasicPreparedQuery(
					readOnly,
					"WITH doomed AS (SELECT id FROM users) DELETE FROM users WHERE id IN (SELECT id FROM doomed) RETURNING id",
				),
			).toThrow(ReadOnlyViolationError);
			expect(
				executeBasicPreparedQuery(
					readOnly,
					"WITH x AS (SELECT 1 AS one) SELECT one FROM x",
				).results,
			).toEqual([{ one: 1 }]);
		} finally {
			readOnly.close();
			writable.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
