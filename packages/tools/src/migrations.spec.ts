import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { getMigrationsDir, resolveMigrationTargets } from "./migrations.js";

describe("getMigrationsDir", () => {
	test("defaults to migrations/ inside the project directory", () => {
		expect(getMigrationsDir("/repo/app", {}, "/repo/app/deploy")).toBe(
			"/repo/app/migrations",
		);
	});

	test("resolves the configured path against the config directory", () => {
		expect(
			getMigrationsDir(
				"/repo",
				{ migrations: "../../db/migrations" },
				"/repo/deploy/kr",
			),
		).toBe("/repo/db/migrations");
	});
});

describe("resolveMigrationTargets", () => {
	let repoDir: string;

	beforeEach(() => {
		repoDir = mkdtempSync(join(tmpdir(), "ploy-migrations-"));
	});

	afterEach(() => {
		rmSync(repoDir, { recursive: true, force: true });
	});

	test("reads migrations from the configured directory", () => {
		const configDir = join(repoDir, "deploy", "kr");
		const migrationsDir = join(repoDir, "migrations");
		mkdirSync(configDir, { recursive: true });
		mkdirSync(migrationsDir, { recursive: true });
		writeFileSync(join(migrationsDir, "001_init.sql"), "SELECT 1;");

		const targets = resolveMigrationTargets(
			configDir,
			{ db: { DB: "kr" }, migrations: "../../migrations" },
			configDir,
		);

		expect(targets).toEqual([
			{
				bindingName: "DB",
				databaseName: "kr",
				migrationsDir,
				files: ["001_init.sql"],
			},
		]);
	});
});
