import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createDbHandler } from "@/services/db-service.js";
import { openDatabase, type SqliteDatabase } from "@/utils/sqlite-db.js";

function createTestApp(db: SqliteDatabase) {
	const app = new Hono();
	app.post(
		"/db",
		createDbHandler(() => db),
	);
	return app;
}

function post(app: Hono, body: unknown) {
	return app.request("/db", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

describe("db service D1 compatibility", () => {
	let db: SqliteDatabase;
	let app: Hono;

	beforeEach(() => {
		db = openDatabase(":memory:");
		db.exec(
			`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)`,
		);
		app = createTestApp(db);
	});

	test("returns D1-style meta fields for writes", async () => {
		const response = await post(app, {
			bindingName: "DB",
			method: "prepare",
			query: "INSERT INTO users (name) VALUES (?)",
			params: ["Ada"],
		});
		const body = (await response.json()) as {
			success: boolean;
			meta: {
				changes?: number;
				last_row_id?: number;
				changed_db?: boolean;
				served_by?: string;
			};
		};

		expect(body.success).toBe(true);
		expect(body.meta.changes).toBe(1);
		expect(body.meta.last_row_id).toBe(1);
		expect(body.meta.changed_db).toBe(true);
		expect(body.meta.served_by).toBe("ploy-emulator");
	});

	test("batches prepared statements in one request", async () => {
		const response = await post(app, {
			bindingName: "DB",
			method: "batch",
			statements: [
				{
					query: "INSERT INTO users (name) VALUES (?)",
					params: ["Ada"],
				},
				{
					query: "SELECT name FROM users",
				},
			],
		});
		const body = (await response.json()) as Array<{
			results: Array<{ name: string }>;
			meta: { changes?: number };
		}>;

		expect(body).toHaveLength(2);
		expect(body[0]?.meta.changes).toBe(1);
		expect(body[1]?.results).toEqual([{ name: "Ada" }]);
	});

	test("returns inserted rows for INSERT ... RETURNING", async () => {
		const response = await post(app, {
			bindingName: "DB",
			method: "prepare",
			query: "INSERT INTO users (name) VALUES (?) RETURNING id, name",
			params: ["Ada"],
		});
		const body = (await response.json()) as {
			results: Array<{ id: number; name: string }>;
			meta: { changes?: number; changed_db?: boolean; rows_read?: number };
		};

		expect(body.results).toEqual([{ id: 1, name: "Ada" }]);
		expect(body.meta.changes).toBe(1);
		expect(body.meta.changed_db).toBe(true);
		// RETURNING isn't a read; the row count is reported under rows_written.
		expect(body.meta.rows_read).toBe(0);
	});

	test("returns rows for UPDATE ... RETURNING", async () => {
		db.prepare("INSERT INTO users (name) VALUES (?)").run("Ada");
		db.prepare("INSERT INTO users (name) VALUES (?)").run("Grace");

		const response = await post(app, {
			bindingName: "DB",
			method: "prepare",
			query: "UPDATE users SET name = ? WHERE name = ? RETURNING id, name",
			params: ["Ada Lovelace", "Ada"],
		});
		const body = (await response.json()) as {
			results: Array<{ id: number; name: string }>;
			meta: { changes?: number };
		};

		expect(body.results).toEqual([{ id: 1, name: "Ada Lovelace" }]);
		expect(body.meta.changes).toBe(1);
	});

	test("returns deleted rows for DELETE ... RETURNING in batch", async () => {
		db.prepare("INSERT INTO users (name) VALUES (?)").run("Ada");

		const response = await post(app, {
			bindingName: "DB",
			method: "batch",
			statements: [
				{
					query: "DELETE FROM users WHERE name = ? RETURNING id",
					params: ["Ada"],
				},
				{ query: "SELECT COUNT(*) AS n FROM users" },
			],
		});
		const body = (await response.json()) as Array<{
			results: unknown[];
			meta: { changes?: number; changed_db?: boolean };
		}>;

		expect(body[0]?.results).toEqual([{ id: 1 }]);
		expect(body[0]?.meta.changes).toBe(1);
		expect(body[0]?.meta.changed_db).toBe(true);
		expect(body[1]?.results).toEqual([{ n: 0 }]);
	});

	test.each([
		[
			"WITH ... SELECT",
			"WITH named AS (SELECT name FROM users) SELECT * FROM named",
		],
		["VALUES", "VALUES ('Ada')"],
		["a leading line comment", "-- list users\nSELECT name FROM users"],
		["a leading block comment", "/* list */ SELECT name FROM users"],
		["a lowercase select", "  select name from users"],
	])("returns rows for %s", async (_label, query) => {
		db.prepare("INSERT INTO users (name) VALUES (?)").run("Ada");

		const response = await post(app, {
			bindingName: "DB",
			method: "prepare",
			query,
		});
		const body = (await response.json()) as {
			results: Array<Record<string, unknown>>;
			meta: { rows_read: number; changes: number; changed_db: boolean };
		};

		expect(Object.values(body.results[0] ?? {})).toEqual(["Ada"]);
		expect(body.meta.rows_read).toBe(1);
		expect(body.meta.changes).toBe(0);
		expect(body.meta.changed_db).toBe(false);
	});

	test("reports changes and last_row_id for a comment-prefixed INSERT ... RETURNING", async () => {
		db.prepare("INSERT INTO users (name) VALUES (?)").run("Ada");

		const response = await post(app, {
			bindingName: "DB",
			method: "prepare",
			query: "/* drizzle */ INSERT INTO users (name) VALUES (?) RETURNING id",
			params: ["Grace"],
		});
		const body = (await response.json()) as {
			results: unknown[];
			meta: { changes: number; last_row_id: number; changed_db: boolean };
		};

		expect(body.results).toEqual([{ id: 2 }]);
		expect(body.meta.changes).toBe(1);
		expect(body.meta.last_row_id).toBe(2);
		expect(body.meta.changed_db).toBe(true);
	});

	test("runs writes whose string values mention RETURNING", async () => {
		const response = await post(app, {
			bindingName: "DB",
			method: "prepare",
			query: "INSERT INTO users (name) VALUES ('returning customer')",
		});
		const body = (await response.json()) as {
			results: unknown[];
			meta: { changes: number; last_row_id: number };
		};

		expect(response.status).toBe(200);
		expect(body.results).toEqual([]);
		expect(body.meta.changes).toBe(1);
		expect(body.meta.last_row_id).toBe(1);
	});

	test("does not report a previous write's changes on a later SELECT", async () => {
		const response = await post(app, {
			bindingName: "DB",
			method: "batch",
			statements: [
				{ query: "INSERT INTO users (name) VALUES ('Ada')" },
				{ query: "WITH u AS (SELECT id FROM users) SELECT id FROM u" },
			],
		});
		const body = (await response.json()) as Array<{
			results: unknown[];
			meta: { changes: number; changed_db: boolean };
		}>;

		expect(body[1]?.results).toEqual([{ id: 1 }]);
		expect(body[1]?.meta.changes).toBe(0);
		expect(body[1]?.meta.changed_db).toBe(false);
	});

	test("returns Cloudflare-style exec metadata", async () => {
		const response = await post(app, {
			bindingName: "DB",
			method: "exec",
			query:
				"CREATE TABLE audit (id INTEGER PRIMARY KEY); INSERT INTO audit DEFAULT VALUES;",
		});
		const body = (await response.json()) as {
			count: number;
			duration: number;
		};

		expect(body.count).toBe(2);
		expect(body.duration).toBeGreaterThanOrEqual(0);
	});
});

describe("db service statement limits", () => {
	let db: SqliteDatabase;
	let app: Hono;

	function insertMany(count: number): string {
		const values = Array.from({ length: count }, () => "(?)").join(",");
		return `INSERT INTO users (name) VALUES ${values}`;
	}

	function names(count: number): string[] {
		return Array.from({ length: count }, (_, index) => `user-${String(index)}`);
	}

	async function countUsers(): Promise<number> {
		const response = await post(app, {
			bindingName: "DB",
			method: "prepare",
			query: "SELECT COUNT(*) AS count FROM users",
		});
		const body = (await response.json()) as {
			results: Array<{ count: number }>;
		};
		return body.results[0]?.count ?? 0;
	}

	beforeEach(() => {
		db = openDatabase(":memory:");
		db.exec(
			`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)`,
		);
		app = createTestApp(db);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	test("accepts 100 bound params by default", async () => {
		const response = await post(app, {
			bindingName: "DB",
			method: "prepare",
			query: insertMany(100),
			params: names(100),
		});

		expect(response.status).toBe(200);
		expect(await countUsers()).toBe(100);
	});

	test("rejects 101 bound params with 400 and writes nothing", async () => {
		const response = await post(app, {
			bindingName: "DB",
			method: "prepare",
			query: insertMany(101),
			params: names(101),
		});
		const body = (await response.json()) as { error: string };

		expect(response.status).toBe(400);
		expect(body.error).toMatch(
			/101 bound params exceeds DB_MAX_SQL_BOUND_PARAMS \(100\)/,
		);
		expect(await countUsers()).toBe(0);
	});

	test("rejects SQL text over 100 KB with 400", async () => {
		const response = await post(app, {
			bindingName: "DB",
			method: "prepare",
			query: `SELECT '${"a".repeat(101 * 1024)}' AS value`,
		});
		const body = (await response.json()) as { error: string };

		expect(response.status).toBe(400);
		expect(body.error).toMatch(/exceeds DB_MAX_SQL_LENGTH_BYTES \(102400\)/);
	});

	test("rejects a batch over 100 statements with 400 and writes nothing", async () => {
		const response = await post(app, {
			bindingName: "DB",
			method: "batch",
			statements: Array.from({ length: 101 }, () => ({
				query: "INSERT INTO users (name) VALUES ('batch')",
			})),
		});
		const body = (await response.json()) as { error: string };

		expect(response.status).toBe(400);
		expect(body.error).toMatch(
			/Batch of 101 statements exceeds DB_MAX_BATCH_STATEMENTS \(100\)/,
		);
		expect(await countUsers()).toBe(0);
	});

	test("rejects a batch where one statement breaks a limit", async () => {
		const response = await post(app, {
			bindingName: "DB",
			method: "batch",
			statements: [
				{ query: "INSERT INTO users (name) VALUES ('ok')" },
				{ query: insertMany(101), params: names(101) },
			],
		});

		expect(response.status).toBe(400);
		expect(await countUsers()).toBe(0);
	});

	test("accepts an exec script with more statements than a batch allows", async () => {
		// Migrations arrive as one exec, so exec has its own roomier cap.
		const response = await post(app, {
			bindingName: "DB",
			method: "exec",
			query: Array.from(
				{ length: 150 },
				(_, index) => `INSERT INTO users (name) VALUES ('u${String(index)}');`,
			).join("\n"),
		});
		const body = (await response.json()) as { count: number };

		expect(response.status).toBe(200);
		expect(body.count).toBe(150);
		expect(await countUsers()).toBe(150);
	});

	test("counts exec statements without tripping over semicolons in strings", async () => {
		const response = await post(app, {
			bindingName: "DB",
			method: "exec",
			query: `INSERT INTO users (name) VALUES ('a;b;c');
				-- trailing; comment;
				INSERT INTO users (name) VALUES ('d');`,
		});
		const body = (await response.json()) as { count: number };

		expect(body.count).toBe(2);
	});

	test("rejects an exec script over the statement cap with 400", async () => {
		vi.stubEnv("DB_MAX_EXEC_STATEMENTS", "3");

		const response = await post(app, {
			bindingName: "DB",
			method: "exec",
			query: Array.from(
				{ length: 4 },
				() => "INSERT INTO users (name) VALUES ('x');",
			).join("\n"),
		});
		const body = (await response.json()) as { error: string };

		expect(response.status).toBe(400);
		expect(body.error).toMatch(
			/SQL script of 4 statements exceeds DB_MAX_EXEC_STATEMENTS \(3\)/,
		);
		expect(await countUsers()).toBe(0);
	});

	test("holds each statement in an exec script to the per-statement cap", async () => {
		const response = await post(app, {
			bindingName: "DB",
			method: "exec",
			query: `INSERT INTO users (name) VALUES ('ok');
				INSERT INTO users (name) VALUES ('${"a".repeat(101 * 1024)}');`,
		});
		const body = (await response.json()) as { error: string };

		expect(response.status).toBe(400);
		expect(body.error).toMatch(/exceeds DB_MAX_SQL_LENGTH_BYTES \(102400\)/);
		expect(await countUsers()).toBe(0);
	});

	test("honours env overrides so local dev can match a tuned deployment", async () => {
		vi.stubEnv("DB_MAX_SQL_BOUND_PARAMS", "2");

		const rejected = await post(app, {
			bindingName: "DB",
			method: "prepare",
			query: insertMany(3),
			params: names(3),
		});
		expect(rejected.status).toBe(400);

		const accepted = await post(app, {
			bindingName: "DB",
			method: "prepare",
			query: insertMany(2),
			params: names(2),
		});
		expect(accepted.status).toBe(200);
	});

	test("keeps returning 500 for non-limit errors", async () => {
		const response = await post(app, {
			bindingName: "DB",
			method: "prepare",
			query: "SELECT * FROM missing_table",
		});

		expect(response.status).toBe(500);
	});
});
