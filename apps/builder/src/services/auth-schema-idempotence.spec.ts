import { DatabaseSync } from "node:sqlite";

import { expect, test } from "vitest";

import { AUTH_SCHEMA_SQL } from "./auth-schema.js";

test("auth DDL resumes partial setup and redeploys without changing existing users", () => {
	const sqlite = new DatabaseSync(":memory:");
	try {
		// Simulate interruption after the first table, before sessions/indexes.
		sqlite.exec(`${AUTH_SCHEMA_SQL.split(";")[0]};`);
		sqlite.exec(
			"INSERT INTO ploy_users(id, email, password_hash) VALUES ('existing', 'existing@example.test', 'unchanged');",
		);
		sqlite.exec(AUTH_SCHEMA_SQL);
		sqlite.exec(AUTH_SCHEMA_SQL);
		expect(
			sqlite.prepare("SELECT id, email, password_hash FROM ploy_users").all(),
		).toEqual([
			{
				id: "existing",
				email: "existing@example.test",
				password_hash: "unchanged",
			},
		]);
		expect(
			sqlite
				.prepare(
					"SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
				)
				.all()
				.map((row) => row.name),
		).toEqual([
			"ploy_identities",
			"ploy_passkeys",
			"ploy_refresh_tokens",
			"ploy_sessions",
			"ploy_tokens",
			"ploy_users",
		]);
	} finally {
		sqlite.close();
	}
});
