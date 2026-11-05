import { createHash } from "node:crypto";
import { mkdir, rm, symlink, writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	collectMigrationChecksums,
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

function mockDatabase(
	applied: { filename: string; checksum?: string | null }[],
	hasChecksumColumn = true,
) {
	prepareDatabaseQueryMock.mockImplementation(
		async ({ query }: { query: string }) => ({
			results: query.includes("pragma_table_info")
				? [
						{ name: "filename" },
						{ name: "executed_at" },
						...(hasChecksumColumn ? [{ name: "checksum" }] : []),
					]
				: applied.map((row) => ({ checksum: null, ...row })),
			success: true,
			meta: { duration: 0, rows_read: applied.length, rows_written: 0 },
		}),
	);
	execDatabaseQueryMock.mockResolvedValue({});
}

const sha256 = (value: string) =>
	createHash("sha256").update(value).digest("hex");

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

		mockDatabase([
			{
				filename: "001_first.sql",
				checksum: sha256("CREATE TABLE one(id INTEGER PRIMARY KEY);"),
			},
		]);
		const onApplied = vi.fn();

		const result = await runProjectDbMigrations({
			deploymentId: "dep_123",
			migrationsDir: join(sourceDir, "migrations"),
			organizationId: "org_123",
			databaseBindings: [{ bindingName: "DB", databaseId: "db_123" }],
			onApplied,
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
		expect(execDatabaseQueryMock.mock.calls[1]?.[0].query).toContain(
			`VALUES ('002_second.sql', '${sha256("CREATE TABLE two(id INTEGER PRIMARY KEY);")}')`,
		);
		expect(onApplied).toHaveBeenCalledExactlyOnceWith({
			bindingName: "DB",
			databaseId: "db_123",
			filename: "002_second.sql",
			checksum: sha256("CREATE TABLE two(id INTEGER PRIMARY KEY);"),
		});
	});

	test("refuses to deploy when an applied migration was edited", async () => {
		const migrationsDir = join(sourceDir, "migrations");
		await mkdir(migrationsDir, { recursive: true });
		await writeFile(
			join(migrationsDir, "001_first.sql"),
			"CREATE TABLE one(id INTEGER PRIMARY KEY, name TEXT);",
		);
		mockDatabase([
			{
				filename: "001_first.sql",
				checksum: sha256("CREATE TABLE one(id INTEGER PRIMARY KEY);"),
			},
		]);

		await expect(
			runProjectDbMigrations({
				deploymentId: "dep_123",
				migrationsDir,
				organizationId: "org_123",
				databaseBindings: [{ bindingName: "DB", databaseId: "db_123" }],
			}),
		).rejects.toThrow("was changed after it was applied");
		expect(execDatabaseQueryMock).toHaveBeenCalledTimes(1);
	});

	test("adds the checksum column and backfills legacy rows", async () => {
		const migrationsDir = join(sourceDir, "migrations");
		await mkdir(migrationsDir, { recursive: true });
		await writeFile(join(migrationsDir, "001_first.sql"), "SELECT 1;");
		mockDatabase([{ filename: "001_first.sql" }], false);

		const result = await runProjectDbMigrations({
			deploymentId: "dep_123",
			migrationsDir,
			organizationId: "org_123",
			databaseBindings: [{ bindingName: "DB", databaseId: "db_123" }],
		});

		expect(result).toMatchObject({ appliedCount: 0, skippedCount: 1 });
		const queries = execDatabaseQueryMock.mock.calls.map(
			(call) => (call[0] as { query: string }).query,
		);
		expect(queries[1]).toContain(
			`ALTER TABLE ${PLOY_DB_MIGRATIONS_TABLE} ADD COLUMN checksum TEXT`,
		);
		expect(queries[2]).toContain(
			`SET checksum = '${sha256("SELECT 1;")}' WHERE filename = '001_first.sql' AND checksum IS NULL`,
		);
	});

	test("rejects Git LFS pointers", async () => {
		const migrationsDir = join(sourceDir, "migrations");
		await mkdir(migrationsDir, { recursive: true });
		await writeFile(
			join(migrationsDir, "001_first.sql"),
			"version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12\n",
		);
		mockDatabase([]);

		await expect(
			runProjectDbMigrations({
				deploymentId: "dep_123",
				migrationsDir,
				organizationId: "org_123",
				databaseBindings: [{ bindingName: "DB", databaseId: "db_123" }],
			}),
		).rejects.toThrow("Git LFS pointer");
	});

	test("supports binding-specific migration directories", async () => {
		const bindingDir = join(sourceDir, "migrations", "PRIMARY_DB");
		await mkdir(bindingDir, { recursive: true });
		await writeFile(
			join(bindingDir, "001_users.sql"),
			"CREATE TABLE users(id INTEGER PRIMARY KEY);",
		);

		mockDatabase([]);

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

		mockDatabase([]);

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

describe("collectMigrationChecksums", () => {
	let dir: string;

	beforeEach(async () => {
		dir = join(tmpdir(), `builder-checksums-${String(Date.now())}`);
		await mkdir(join(dir, "DB", "20260101_init"), { recursive: true });
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	test("hashes sql files by relative path and ignores symlinks", async () => {
		await writeFile(join(dir, "001.sql"), "a");
		await writeFile(join(dir, "DB", "20260101_init", "migration.sql"), "b");
		await writeFile(join(dir, "DB", "notes.md"), "c");
		await symlink(join(dir, "001.sql"), join(dir, "002.sql"));

		expect(await collectMigrationChecksums(dir)).toEqual({
			"001.sql": sha256("a"),
			"DB/20260101_init/migration.sql": sha256("b"),
		});
		expect(await collectMigrationChecksums(join(dir, "missing"))).toEqual({});
	});
});

test("sends migration SQL and bookkeeping through the guarded operation", async function guardedOperation() {
	const sourceDir = await mkdtemp(join(tmpdir(), "builder-guarded-migration-"));
	try {
		const migrationsDir = join(sourceDir, "migrations");
		await mkdir(migrationsDir);
		await writeFile(
			join(migrationsDir, "001_rebuild.sql"),
			"PRAGMA foreign_keys=OFF; SELECT 1; PRAGMA foreign_keys=ON;",
		);
		execDatabaseQueryMock.mockReset();
		execDatabaseQueryMock.mockResolvedValue({});
		mockDatabase([]);
		await runProjectDbMigrations({
			deploymentId: "dep_guarded",
			migrationsDir,
			organizationId: "org_guarded",
			databaseBindings: [{ bindingName: "DB", databaseId: "db_guarded" }],
		});
		const calls = execDatabaseQueryMock.mock.calls.filter(([payload]) =>
			payload.query.includes(`INSERT INTO ${PLOY_DB_MIGRATIONS_TABLE}`),
		);
		expect(calls).toHaveLength(1);
		expect(calls[0][0]).toMatchObject({
			databaseId: "db_guarded",
			migration: true,
		});
		expect(calls[0][0].query).toContain("PRAGMA foreign_keys=OFF");
	} finally {
		await rm(sourceDir, { recursive: true, force: true });
	}
});
