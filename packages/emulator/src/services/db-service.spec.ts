import { Hono } from "hono";
import { beforeEach, describe, expect, test } from "vitest";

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
