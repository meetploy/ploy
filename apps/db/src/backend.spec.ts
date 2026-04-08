import { mkdtempSync } from "node:fs";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import {
	createDbBackend,
	resolveDbSource,
	resolveStoredTursoDatabaseConfig,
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

	test("resolves Turso configuration from the stored database record", () => {
		const config = resolveStoredTursoDatabaseConfig({
			id: "db_123",
			provider: "turso",
			tursoUrl: "libsql://db_123-org.turso.io",
			tursoAuthToken: "token-123",
		});

		expect(config).toEqual({
			url: "libsql://db_123-org.turso.io",
			authToken: "token-123",
		});
	});

	test("fails loudly when Turso mode is selected without credentials", () => {
		expect(() =>
			resolveStoredTursoDatabaseConfig({
				id: "db_missing",
				provider: "turso",
				tursoUrl: "libsql://db_missing.turso.io",
				tursoAuthToken: null,
			}),
		).toThrow(/missing tursoAuthToken/i);
	});
});
