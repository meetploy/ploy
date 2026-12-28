import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createEmulatorAuthRoutes } from "@/services/auth-service.js";

import {
	applyProjectDbMigrations,
	initializeDatabases,
	type DatabaseManager,
} from "./sqlite.js";

import type { PloyConfig } from "@/config/ploy-config.js";

const config: PloyConfig = {
	kind: "worker",
	db: { DB: "app" },
	auth: { binding: "APP_AUTH" },
};

const USER_MIRROR = `CREATE TABLE "user" (
  id TEXT PRIMARY KEY,
  name TEXT
);`;

// Rebuilds the table to add the reference, as SQLite cannot add a foreign
// key in place; production runs migrations with foreign keys off.
const SHARED_USER_FK = `PRAGMA foreign_keys=OFF;
CREATE TABLE "user_new" (
  id TEXT PRIMARY KEY,
  name TEXT,
  FOREIGN KEY (id) REFERENCES ploy_users(id) ON DELETE RESTRICT
);
INSERT INTO "user_new" SELECT id, name FROM "user";
DROP TABLE "user";
ALTER TABLE "user_new" RENAME TO "user";
PRAGMA foreign_keys=ON;`;

let dir: string;
let manager: DatabaseManager;

function writeMigration(name: string, sql: string): void {
	mkdirSync(join(dir, "migrations"), { recursive: true });
	writeFileSync(join(dir, "migrations", name), sql);
}

function insertAuthUser(id: string, email: string): void {
	manager.emulatorDb
		.prepare(
			"INSERT INTO auth_users (id, email, password_hash, created_at, updated_at) VALUES (?, ?, '', datetime('now'), datetime('now'))",
		)
		.run(id, email);
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ploy-auth-database-"));
	manager = initializeDatabases(dir);
});

afterEach(() => {
	manager.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("local auth database", () => {
	it("applies migrations referencing ploy_users and mirrors sign-ups", async () => {
		writeMigration("0001_user.sql", USER_MIRROR);
		writeMigration("0002_shared_auth_user_fk.sql", SHARED_USER_FK);
		applyProjectDbMigrations(dir, config, manager);

		const app = createEmulatorAuthRoutes(manager.emulatorDb, {});
		const signup = await app.request("http://localhost:4003/signup", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				email: "dev@example.com",
				password: "correct horse battery staple",
			}),
		});
		expect(signup.status).toBe(200);

		const { id } = manager.emulatorDb
			.prepare("SELECT id FROM auth_users WHERE email = ?")
			.get("dev@example.com") as { id: string };
		const appDb = manager.getDatabase("app");
		expect(appDb.prepare("SELECT id, email FROM ploy_users").all()).toEqual([
			{ id, email: "dev@example.com" },
		]);

		appDb.prepare(`INSERT INTO "user" (id, name) VALUES (?, 'Dev')`).run(id);
		expect(() =>
			appDb.prepare(`INSERT INTO "user" (id) VALUES ('missing')`).run(),
		).toThrow(/FOREIGN KEY/);

		manager.emulatorDb
			.prepare("UPDATE auth_users SET email_verified = 1 WHERE id = ?")
			.run(id);
		expect(
			appDb.prepare("SELECT email_verified FROM ploy_users").get(),
		).toEqual({ email_verified: 1 });

		expect(() =>
			manager.emulatorDb.prepare("DELETE FROM auth_users WHERE id = ?").run(id),
		).toThrow(/FOREIGN KEY/);
		appDb.prepare(`DELETE FROM "user"`).run();
		manager.emulatorDb.prepare("DELETE FROM auth_users WHERE id = ?").run(id);
		expect(appDb.prepare("SELECT id FROM ploy_users").all()).toEqual([]);
	});

	it("backfills existing local users before applying migrations", () => {
		writeMigration("0001_user.sql", USER_MIRROR);
		applyProjectDbMigrations(dir, { ...config, auth: undefined }, manager);
		insertAuthUser("existing", "existing@example.com");
		manager
			.getDatabase("app")
			.prepare(`INSERT INTO "user" (id) VALUES ('existing')`)
			.run();

		writeMigration("0002_shared_auth_user_fk.sql", SHARED_USER_FK);
		applyProjectDbMigrations(dir, config, manager);

		expect(
			manager.getDatabase("app").prepare(`SELECT id FROM "user"`).all(),
		).toEqual([{ id: "existing" }]);
	});

	it("rejects a migration that leaves foreign key violations", () => {
		writeMigration("0001_user.sql", USER_MIRROR);
		applyProjectDbMigrations(dir, { ...config, auth: undefined }, manager);
		manager
			.getDatabase("app")
			.prepare(`INSERT INTO "user" (id) VALUES ('orphan')`)
			.run();

		writeMigration("0002_shared_auth_user_fk.sql", SHARED_USER_FK);
		expect(() => applyProjectDbMigrations(dir, config, manager)).toThrow(
			/foreign key violation/,
		);
		expect(
			manager
				.getDatabase("app")
				.prepare(
					"SELECT sql FROM sqlite_master WHERE name = 'user' AND sql LIKE '%ploy_users%'",
				)
				.all(),
		).toEqual([]);
	});
});
