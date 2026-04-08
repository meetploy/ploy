import { mkdtempSync } from "node:fs";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import {
	createDbBackend,
	resolveDbSource,
	resolveTursoDatabaseConfig,
} from "./backend.js";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("db backend", () => {
	test("defaults to local source and preserves current sqlite behavior", async () => {
		const storageDir = mkdtempSync(join(tmpdir(), "ploy-db-backend-"));
		tempDirs.push(storageDir);

		const backend = createDbBackend({
			DB_STORAGE_DIR: storageDir,
		});

		expect(resolveDbSource({ DB_STORAGE_DIR: storageDir })).toBe("local");

		await backend.exec(
			"db_local",
			"CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);",
		);
		await backend.prepare("db_local", "INSERT INTO users(name) VALUES (?)", [
			"Ada",
		]);

		const result = await backend.prepare(
			"db_local",
			"SELECT id, name FROM users ORDER BY id",
		);

		expect(result.success).toBe(true);
		expect(result.results).toEqual([{ id: 1, name: "Ada" }]);
	});

	test("resolves Turso configuration from maps before falling back to templates", () => {
		const config = resolveTursoDatabaseConfig("db_123", {
			TURSO_DATABASE_URLS: JSON.stringify({
				db_123: "libsql://db_123-org.turso.io",
			}),
			TURSO_DATABASE_URL_TEMPLATE: "libsql://{databaseId}-fallback.turso.io",
			TURSO_AUTH_TOKENS: JSON.stringify({
				db_123: "token-123",
			}),
			TURSO_AUTH_TOKEN: "fallback-token",
		});

		expect(config).toEqual({
			url: "libsql://db_123-org.turso.io",
			authToken: "token-123",
		});
	});

	test("fails loudly when Turso mode is selected without credentials", () => {
		expect(() =>
			resolveTursoDatabaseConfig("db_missing", {
				TURSO_DATABASE_URL_TEMPLATE: "libsql://{databaseId}.turso.io",
			}),
		).toThrow(/Missing Turso auth token/);
	});
});
