import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { Client } from "pg";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";

const migration = readFileSync(
	new URL(
		"../migrations/20261008164229_drop_live_log_created_idx/migration.sql",
		import.meta.url,
	),
	"utf8",
);
const schema = `retention_migration_${randomUUID().replaceAll("-", "")}`;
const client = new Client({
	connectionString:
		process.env.DATABASE_URL ??
		"postgres://postgres:pw@localhost:5433/ploytest",
});

async function applyMigration(): Promise<void> {
	await client.query("BEGIN");
	try {
		await client.query(migration);
		await client.query("COMMIT");
	} catch (error) {
		await client.query("ROLLBACK");
		throw error;
	}
}

async function seedLogs(): Promise<void> {
	await client.query(
		`INSERT INTO live_log VALUES ('one', 'deployment', now()), ('two', 'deployment', now())`,
	);
}

async function indexes(): Promise<string[]> {
	const result = await client.query<{ indexname: string }>(
		"SELECT indexname FROM pg_indexes WHERE schemaname = $1 ORDER BY indexname",
		[schema],
	);
	return result.rows.map((row) => row.indexname);
}

describe("live-log retention index rollout", () => {
	beforeAll(async () => {
		await client.connect();
	});

	beforeEach(async () => {
		await client.query(`CREATE SCHEMA "${schema}"`);
		await client.query(`SET search_path TO "${schema}"`);
		await client.query(
			`CREATE TABLE live_log (id text PRIMARY KEY, deployment_id text COLLATE "C" NOT NULL, created_at timestamp NOT NULL)`,
		);
		await client.query(
			"CREATE INDEX live_log_created_at_idx ON live_log (created_at)",
		);
	});

	afterEach(async () => {
		await client.query("ROLLBACK");
		await client.query(`DROP SCHEMA "${schema}" CASCADE`);
	});

	afterAll(async () => {
		await client.end();
	});

	test("supports empty installations and preserves the caller's lock timeout", async () => {
		await client.query("BEGIN");
		await client.query("SET LOCAL lock_timeout = '7s'");
		await client.query(migration);
		expect((await client.query("SHOW lock_timeout")).rows).toEqual([
			{ lock_timeout: "7s" },
		]);
		expect(await indexes()).toEqual([
			"live_log_deployment_id_created_at_idx",
			"live_log_pkey",
		]);
		await client.query("COMMIT");
	});

	test("rejects a populated table before starting a blocking index build", async () => {
		await seedLogs();
		await expect(applyMigration()).rejects.toThrow(
			"run the CREATE INDEX CONCURRENTLY command",
		);
		expect(await indexes()).toEqual([
			"live_log_created_at_idx",
			"live_log_pkey",
		]);
		expect(
			(await client.query("SELECT id FROM live_log ORDER BY id")).rows,
		).toEqual([{ id: "one" }, { id: "two" }]);
	});

	test("requires concurrent creation for an empty table with existing heap pages", async () => {
		await seedLogs();
		await client.query("DELETE FROM live_log");
		await expect(applyMigration()).rejects.toThrow(
			"run the CREATE INDEX CONCURRENTLY command",
		);
		expect(await indexes()).toEqual([
			"live_log_created_at_idx",
			"live_log_pkey",
		]);
	});

	test("adopts a concurrently built index without rebuilding it", async () => {
		await seedLogs();
		await client.query(
			"CREATE INDEX CONCURRENTLY live_log_retention_prebuilt_idx ON live_log (deployment_id, created_at)",
		);
		const before = await client.query<{ oid: number }>(
			"SELECT 'live_log_retention_prebuilt_idx'::regclass::oid AS oid",
		);
		await applyMigration();
		const after = await client.query<{ oid: number }>(
			"SELECT 'live_log_deployment_id_created_at_idx'::regclass::oid AS oid",
		);
		expect(after.rows).toEqual(before.rows);
		expect(await indexes()).toEqual([
			"live_log_deployment_id_created_at_idx",
			"live_log_pkey",
		]);
	});

	test("bounds metadata lock waits and preserves the staged index on failure", async () => {
		await seedLogs();
		await client.query(
			"CREATE INDEX CONCURRENTLY live_log_retention_prebuilt_idx ON live_log (deployment_id, created_at)",
		);
		const writer = new Client({
			connectionString:
				process.env.DATABASE_URL ??
				"postgres://postgres:pw@localhost:5433/ploytest",
		});
		await writer.connect();
		try {
			await writer.query("BEGIN");
			await writer.query(
				`INSERT INTO "${schema}".live_log VALUES ('busy', 'deployment', now())`,
			);
			await expect(applyMigration()).rejects.toThrow("lock timeout");
			expect(await indexes()).toEqual([
				"live_log_created_at_idx",
				"live_log_pkey",
				"live_log_retention_prebuilt_idx",
			]);
		} finally {
			await writer.query("ROLLBACK");
			await writer.end();
		}
	});

	test("rejects a prepared index with the wrong column order", async () => {
		await seedLogs();
		await client.query(
			"CREATE INDEX CONCURRENTLY live_log_retention_prebuilt_idx ON live_log (created_at, deployment_id)",
		);
		await expect(applyMigration()).rejects.toThrow(
			"must be a valid btree index",
		);
		expect(await indexes()).toContain("live_log_created_at_idx");
	});

	test("rejects an invalid index left by a failed concurrent build", async () => {
		await seedLogs();
		await expect(
			client.query(
				"CREATE UNIQUE INDEX CONCURRENTLY live_log_retention_prebuilt_idx ON live_log (deployment_id, created_at)",
			),
		).rejects.toThrow();
		const invalid = await client.query<{ indisvalid: boolean }>(
			"SELECT indisvalid FROM pg_index WHERE indexrelid = 'live_log_retention_prebuilt_idx'::regclass",
		);
		expect(invalid.rows).toEqual([{ indisvalid: false }]);
		await expect(applyMigration()).rejects.toThrow(
			"must be a valid btree index",
		);
		expect(await indexes()).toContain("live_log_created_at_idx");
	});
});
