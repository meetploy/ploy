import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	PLOY_DB_MIGRATIONS_TABLE,
	runProjectDbMigrations,
} from "./db-migrations.js";

const {
	prepareDatabaseQueryMock,
	execDatabaseQueryMock,
	addLogEntryMock,
	ensureDatabasePlacementMock,
} = vi.hoisted(() => ({
	prepareDatabaseQueryMock: vi.fn(),
	execDatabaseQueryMock: vi.fn(),
	addLogEntryMock: vi.fn(),
	ensureDatabasePlacementMock: vi.fn(),
}));

vi.mock("./db-service.js", () => ({
	prepareDatabaseQuery: prepareDatabaseQueryMock,
	execDatabaseQuery: execDatabaseQueryMock,
}));

vi.mock("@/utils/add-log-entry.js", () => ({
	addLogEntry: addLogEntryMock,
}));

vi.mock("@meetploy/db", () => ({
	BuildLogLevel: {
		INFO: "info",
		WARNING: "warning",
		ERROR: "error",
	},
	ensureDatabasePlacement: ensureDatabasePlacementMock,
}));

describe("runProjectDbMigrations", () => {
	let sourceDir: string;

	beforeEach(async () => {
		sourceDir = join(tmpdir(), `builder-db-migrations-${String(Date.now())}`);
		await mkdir(sourceDir, { recursive: true });
		prepareDatabaseQueryMock.mockReset();
		execDatabaseQueryMock.mockReset();
		addLogEntryMock.mockReset();
		ensureDatabasePlacementMock.mockReset();
		ensureDatabasePlacementMock.mockResolvedValue(null);
	});

	afterEach(async () => {
		await rm(sourceDir, { recursive: true, force: true });
	});

	test("runs root migrations in filename order for a single database binding", async () => {
		const migrationsDir = join(sourceDir, "migrations");
		await mkdir(migrationsDir, { recursive: true });
		await writeFile(
			join(migrationsDir, "002_second.sql"),
			"CREATE TABLE two(id INTEGER PRIMARY KEY);",
		);
		await writeFile(
			join(migrationsDir, "001_first.sql"),
			"CREATE TABLE one(id INTEGER PRIMARY KEY);",
		);

		prepareDatabaseQueryMock.mockResolvedValue({
			results: [{ filename: "001_first.sql" }],
			success: true,
			meta: { duration: 0, rows_read: 1, rows_written: 0 },
		});
		execDatabaseQueryMock.mockResolvedValue({});

		const result = await runProjectDbMigrations({
			deploymentId: "dep_123",
			migrationsDir: join(sourceDir, "migrations"),
			organizationId: "org_123",
			databaseBindings: [{ bindingName: "DB", databaseId: "db_123" }],
		});

		expect(result).toEqual({
			appliedCount: 1,
			skippedCount: 1,
			targetCount: 1,
		});

		expect(execDatabaseQueryMock).toHaveBeenCalledTimes(2);
		expect(execDatabaseQueryMock).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				databaseId: "db_123",
				query: expect.stringContaining(
					`CREATE TABLE IF NOT EXISTS ${PLOY_DB_MIGRATIONS_TABLE}`,
				),
			}),
			undefined,
		);
		expect(execDatabaseQueryMock).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				databaseId: "db_123",
				query: expect.stringContaining("002_second.sql"),
			}),
			undefined,
		);
		expect(execDatabaseQueryMock.mock.calls[1]?.[0].query).toContain(
			"CREATE TABLE two",
		);
	});

	test("supports binding-specific migration directories", async () => {
		const bindingDir = join(sourceDir, "migrations", "PRIMARY_DB");
		await mkdir(bindingDir, { recursive: true });
		await writeFile(
			join(bindingDir, "001_users.sql"),
			"CREATE TABLE users(id INTEGER PRIMARY KEY);",
		);

		prepareDatabaseQueryMock.mockResolvedValue({
			results: [],
			success: true,
			meta: { duration: 0, rows_read: 0, rows_written: 0 },
		});
		execDatabaseQueryMock.mockResolvedValue({});

		const result = await runProjectDbMigrations({
			deploymentId: "dep_123",
			migrationsDir: join(sourceDir, "migrations"),
			organizationId: "org_123",
			databaseBindings: [
				{ bindingName: "PRIMARY_DB", databaseId: "db_primary" },
				{ bindingName: "ANALYTICS_DB", databaseId: "db_analytics" },
			],
		});

		expect(result).toEqual({
			appliedCount: 1,
			skippedCount: 0,
			targetCount: 1,
		});
		expect(execDatabaseQueryMock).toHaveBeenCalledTimes(2);
		expect(execDatabaseQueryMock.mock.calls[1]?.[0]).toMatchObject({
			databaseId: "db_primary",
		});
	});

	test("supports nested migration folders with arbitrary sql filenames", async () => {
		const nestedMigrationDir = join(
			sourceDir,
			"migrations",
			"20260403171410_init",
		);
		await mkdir(nestedMigrationDir, { recursive: true });
		await writeFile(
			join(nestedMigrationDir, "migration.sql"),
			"CREATE TABLE users(id INTEGER PRIMARY KEY);",
		);
		await writeFile(join(nestedMigrationDir, "snapshot.json"), "{}");

		prepareDatabaseQueryMock.mockResolvedValue({
			results: [],
			success: true,
			meta: { duration: 0, rows_read: 0, rows_written: 0 },
		});
		execDatabaseQueryMock.mockResolvedValue({});

		const result = await runProjectDbMigrations({
			deploymentId: "dep_123",
			migrationsDir: join(sourceDir, "migrations"),
			organizationId: "org_123",
			databaseBindings: [{ bindingName: "DB", databaseId: "db_123" }],
		});

		expect(result).toEqual({
			appliedCount: 1,
			skippedCount: 0,
			targetCount: 1,
		});
		expect(execDatabaseQueryMock.mock.calls[1]?.[0].query).toContain(
			"20260403171410_init/migration.sql",
		);
	});

	test("rejects root migrations when multiple non-auth database bindings exist", async () => {
		const migrationsDir = join(sourceDir, "migrations");
		await mkdir(migrationsDir, { recursive: true });
		await writeFile(
			join(migrationsDir, "001_users.sql"),
			"CREATE TABLE users(id INTEGER PRIMARY KEY);",
		);

		await expect(
			runProjectDbMigrations({
				deploymentId: "dep_123",
				migrationsDir: join(sourceDir, "migrations"),
				organizationId: "org_123",
				databaseBindings: [
					{ bindingName: "DB", databaseId: "db_123" },
					{ bindingName: "ANALYTICS", databaseId: "db_456" },
				],
			}),
		).rejects.toThrow("root migrations entries but 2 database bindings");
	});
});
