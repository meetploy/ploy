import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app, clearDatabaseCache } from "./serve.js";

describe("db exec", () => {
	let storageDir: string;
	let databaseId: string;

	beforeEach(() => {
		storageDir = join(tmpdir(), `ploy-db-test-${randomUUID()}`);
		databaseId = randomUUID();
		process.env.DB_STORAGE_DIR = storageDir;
		process.env.NODE_ENV = "test";
	});

	afterEach(async () => {
		clearDatabaseCache();
		await rm(storageDir, { force: true, recursive: true });
	});

	test("allows callers to manage their own transaction in exec", async () => {
		const execResponse = await app.request("http://localhost/", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				databaseId,
				method: "exec",
				query: `
BEGIN;
CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
INSERT INTO users (name) VALUES ('Alice');
COMMIT;
`,
			}),
		});

		expect(execResponse.status).toBe(200);

		const selectResponse = await app.request("http://localhost/", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				databaseId,
				method: "prepare",
				query: "SELECT name FROM users",
			}),
		});

		expect(selectResponse.status).toBe(200);
		await expect(selectResponse.json()).resolves.toMatchObject({
			success: true,
			results: [{ name: "Alice" }],
		});
	});

	test("keeps multi-statement exec atomic when no transaction is provided", async () => {
		const execResponse = await app.request("http://localhost/", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				databaseId,
				method: "exec",
				query: `
CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE);
INSERT INTO users (email) VALUES ('alice@example.com');
INSERT INTO users (email) VALUES ('alice@example.com');
`,
			}),
		});

		expect(execResponse.status).toBe(500);

		const selectResponse = await app.request("http://localhost/", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				databaseId,
				method: "prepare",
				query: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'",
			}),
		});

		expect(selectResponse.status).toBe(200);
		await expect(selectResponse.json()).resolves.toMatchObject({
			success: true,
			results: [],
		});
	});
});
