import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	ReadOnlyViolationError,
	assertReadOnlyStatement,
	isReadOnlyViolation,
	openReadOnlyDatabase,
} from "./read-only.js";

describe("read-only SQLite connection", () => {
	let dir: string;
	let writable: Database.Database;
	let readOnly: Database.Database;

	// What the DB service does with each statement of a read-only request.
	function run(query: string): unknown[] {
		const statement = readOnly.prepare(query);
		assertReadOnlyStatement(readOnly, statement);
		return statement.reader ? statement.all() : [statement.run()];
	}

	function rowCount(): number {
		return (
			writable.prepare("SELECT COUNT(*) AS count FROM items").get() as {
				count: number;
			}
		).count;
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "ploy-db-read-only-"));
		writable = new Database(join(dir, "default.db"));
		writable.pragma("journal_mode = WAL");
		writable.exec(
			"CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO items (value) VALUES ('a'), ('b');",
		);
		readOnly = openReadOnlyDatabase(join(dir, "default.db"));
	});

	afterEach(() => {
		readOnly.close();
		writable.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it.each([
		"SELECT * FROM items",
		"WITH x AS (SELECT * FROM items) SELECT COUNT(*) FROM x",
		"EXPLAIN QUERY PLAN SELECT * FROM items",
		"PRAGMA table_info(items)",
	])("runs %j", (query) => {
		expect(() => run(query)).not.toThrow();
	});

	it.each([
		"INSERT INTO items (value) VALUES ('c')",
		"UPDATE items SET value = 'z'",
		"DELETE FROM items",
		"WITH x AS (SELECT 1) DELETE FROM items",
		"/* SELECT */ DELETE FROM items",
		"DROP TABLE items",
		"CREATE TABLE other (id INTEGER)",
		"CREATE TEMP TABLE scratch (id INTEGER)",
		"ALTER TABLE items ADD COLUMN extra TEXT",
		"REPLACE INTO items (id, value) VALUES (1, 'x')",
		"PRAGMA user_version = 5",
	])("refuses %j", (query) => {
		let error: unknown;
		try {
			run(query);
		} catch (caught) {
			error = caught;
		}
		expect(isReadOnlyViolation(error)).toBe(true);
		expect(rowCount()).toBe(2);
	});

	it("cannot be switched back to writable within the request", () => {
		run("PRAGMA query_only = OFF");
		const insert = readOnly.prepare("INSERT INTO items (value) VALUES ('c')");
		// Even without the statement check, SQLite refuses the write.
		expect(() => insert.run()).toThrow(
			expect.objectContaining({ code: "SQLITE_READONLY" }),
		);
		expect(rowCount()).toBe(2);
	});

	it("refuses a write hidden after a read in a batch", () => {
		expect(() =>
			readOnly.transaction(() =>
				["SELECT * FROM items", "DELETE FROM items"].map(run),
			)(),
		).toThrow(ReadOnlyViolationError);
		expect(rowCount()).toBe(2);
	});

	it("refuses more than one statement in a single query", () => {
		expect(() => readOnly.prepare("SELECT 1; DELETE FROM items")).toThrow();
		expect(rowCount()).toBe(2);
	});

	it("leaves the writable connection's statements alone", () => {
		const insert = writable.prepare("INSERT INTO items (value) VALUES ('c')");
		expect(() => assertReadOnlyStatement(writable, insert)).not.toThrow();
	});
});

describe("isReadOnlyViolation", () => {
	it("recognises libSQL refusing a read-only token", () => {
		const error = Object.assign(
			new Error("SERVER_ERROR: Server returned HTTP status 403", {
				cause: Object.assign(new Error("HttpServerError"), { status: 403 }),
			}),
			{ code: "SERVER_ERROR" },
		);
		expect(isReadOnlyViolation(error)).toBe(true);
	});

	it("does not treat other failures as refused writes", () => {
		expect(
			isReadOnlyViolation(
				Object.assign(new Error("no such table: missing"), {
					code: "SQLITE_ERROR",
				}),
			),
		).toBe(false);
		expect(isReadOnlyViolation(new Error("fetch failed"))).toBe(false);
		expect(isReadOnlyViolation(undefined)).toBe(false);
	});
});
