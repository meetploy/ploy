import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
	readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { LOCK_TIMEOUT_MS, runMigrations, TURN_TIMEOUT_MS } from "./migrate.js";
import { createThrowawayDatabase } from "./testing/throwaway-database.js";

import type { EventEmitter } from "node:events";

const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
const PENDING = [
	"20270101164321_deployment_kind",
	"20270101215109_email_domain_receive_only",
];
const ALL_ADDED = [
	"deployment.kind",
	"email_domain_receive_only_check",
	"email_domain.receive_only_status",
].sort();
// Merged before the limit existed: raises it for the rest of the run.
const RAISES_LIMIT = "20260810211925_empty_dreaming_celestial";
const RAISED_TIMEOUT_MS = 10_000;
const RAISING_STATEMENT = `-- Fail fast instead of queueing: an ACCESS EXCLUSIVE request blocks every
-- writer that arrives behind it, so waiting on a busy table is worse than
-- aborting. Migrations run at API startup, so a failure here simply retries on
-- the next pod start rather than stalling ingest.
SET lock_timeout = '10s';`;
const TAKE_TURN =
	"SELECT pg_advisory_lock(hashtextextended('ploy-migrations', 0))";

const originalUrl = process.env.DATABASE_URL;
const folders: string[] = [];
let url: string;
let drop: () => Promise<void>;
let admin: Client;
let names: string[];

async function connect(connectionString = url): Promise<Client> {
	const client = new Client({ connectionString });
	await client.connect();
	return client;
}

async function ledger(client = admin): Promise<string[]> {
	const { rows } = await client.query<{ name: string }>(
		"SELECT name FROM drizzle.__drizzle_migrations ORDER BY name",
	);
	return rows.map((row) => row.name);
}

/** What the two newest migrations add. */
async function added(): Promise<string[]> {
	const { rows } = await admin.query<{ name: string }>(`
		SELECT table_name || '.' || column_name AS name
		FROM information_schema.columns
		WHERE (table_name, column_name) IN
			(('deployment', 'kind'), ('email_domain', 'receive_only_status'))
		UNION ALL
		SELECT conname FROM pg_constraint
		WHERE conname = 'email_domain_receive_only_check' AND convalidated
	`);
	return rows.map((row) => row.name).sort();
}

async function waitUntilBlocked(client = admin): Promise<void> {
	await vi.waitFor(
		async () => {
			const { rowCount } = await client.query(
				`SELECT 1 FROM pg_stat_activity
				WHERE datname = current_database() AND wait_event_type = 'Lock'
					AND application_name = 'ploy-migrations'`,
			);
			expect(rowCount).toBe(1);
		},
		{ timeout: 10_000, interval: 20 },
	);
}

/** An open transaction that has read the table. */
async function holdTable(
	table: string,
	connectionString = url,
): Promise<Client> {
	const client = await connect(connectionString);
	await client.query("BEGIN");
	await client.query(`SELECT count(*) FROM ${table}`);
	return client;
}

function temporaryFolder(): string {
	const folder = mkdtempSync(join(tmpdir(), "ploy-migrations-"));
	folders.push(folder);
	return folder;
}

function migrationFolder(name: string, sql: string): string {
	const folder = temporaryFolder();
	mkdirSync(join(folder, name));
	writeFileSync(join(folder, name, "migration.sql"), sql);
	return folder;
}

async function withEmptyDatabase(
	run: (connectionString: string, client: Client) => Promise<void>,
): Promise<void> {
	const database = `ploy_spec_empty_${crypto.randomUUID().replaceAll("-", "")}`;
	await admin.query(`CREATE DATABASE ${database}`);
	const target = new URL(url);
	target.pathname = `/${database}`;
	const client = await connect(target.toString());
	try {
		await run(target.toString(), client);
	} finally {
		await client.end();
		await admin.query(`DROP DATABASE ${database} (FORCE)`);
	}
}

/**
 * What the migrations did to the transaction and to the lock limit, each with
 * the statement it came from: the control commands the server completed, and the
 * limit in effect whenever a statement left another one behind. Asked after
 * every statement, because a limit set for the transaction is gone at its end.
 */
async function controlCommands(
	client: Client,
	migrationsFolder: string,
): Promise<[command: string, statement: string][]> {
	const commands: [string, string][] = [];
	const query = client.query.bind(client) as (
		config: unknown,
		values?: unknown,
	) => Promise<{ rows: { value: string }[] }>;
	const lockLimit = async () =>
		(await query("SELECT current_setting('lock_timeout') AS value")).rows[0]
			.value;

	await query(`SET lock_timeout = ${String(LOCK_TIMEOUT_MS)}`);
	let limit = await lockLimit();
	let statement = "";
	const { connection } = client as unknown as { connection: EventEmitter };
	connection.on("commandComplete", ({ text }: { text: string }) => {
		if (
			/^(?:BEGIN|START|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PREPARE|SET|RESET)/.test(
				text,
			)
		) {
			commands.push([text, statement]);
		}
	});
	vi.spyOn(client, "query").mockImplementation((async (
		config: string | { text: string },
		values?: unknown,
	) => {
		statement = typeof config === "string" ? config : config.text;
		const result = await query(config, values);
		const current = await lockLimit();
		if (current !== limit) {
			commands.push([`lock_timeout is ${current}`, statement]);
			limit = current;
		}
		return result;
	}) as never);
	await migrate(drizzle({ client }), { migrationsFolder });
	return commands;
}

/** The migrations that mention the limit, apart from the one known statement. */
function mentionLockLimit(migrationsFolder: string): string[] {
	return readdirSync(migrationsFolder).filter((name) => {
		const sql = readFileSync(
			join(migrationsFolder, name, "migration.sql"),
			"utf8",
		);
		return /lock_timeout/i.test(
			name === RAISES_LIMIT ? sql.replace(RAISING_STATEMENT, "") : sql,
		);
	});
}

beforeAll(async () => {
	({ drop } = await createThrowawayDatabase());
	url = process.env.DATABASE_URL!;
	admin = await connect();
	names = await ledger();
	await admin.query("CREATE SEQUENCE attempts");
	await admin.query("CREATE TABLE busy (id int)");
	await admin.query(`
		CREATE FUNCTION lock_busy() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN LOCK TABLE busy IN ACCESS EXCLUSIVE MODE; RETURN NULL; END $$
	`);
	await admin.query("CREATE TABLE deferring (id int)");
	await admin.query(`
		CREATE CONSTRAINT TRIGGER lock_busy AFTER INSERT ON deferring
		DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lock_busy()
	`);
}, 120_000);

afterAll(async () => {
	for (const folder of folders) {
		rmSync(folder, { recursive: true });
	}
	await admin.end();
	await drop();
	process.env.DATABASE_URL = originalUrl;
});

beforeEach(async () => {
	await admin.query("ALTER TABLE deployment DROP COLUMN IF EXISTS kind");
	await admin.query(
		"ALTER TABLE email_domain DROP COLUMN IF EXISTS receive_only_status",
	);
	await admin.query(
		"DELETE FROM drizzle.__drizzle_migrations WHERE name = ANY($1)",
		[PENDING],
	);
	await admin.query("ALTER SEQUENCE attempts RESTART");
	expect(await ledger()).toHaveLength(names.length - PENDING.length);
	expect(await added()).toEqual([]);
});

afterEach(() => vi.unstubAllEnvs());

describe("migrations on a busy database", () => {
	test("fail in bounded time, leave nothing behind and apply on the next start", async () => {
		const { rows } = await admin.query<{ name: string }>(
			"SELECT current_database() AS name",
		);
		await admin.query(`ALTER DATABASE ${rows[0].name} SET lock_timeout = 0`);
		const unbounded = new URL(url);
		unbounded.searchParams.set("lock_timeout", "0");
		unbounded.searchParams.set("options", "-c lock_timeout=0");
		vi.stubEnv("DATABASE_URL", unbounded.toString());

		const before = await ledger();
		const holder = await holdTable("deployment");
		const reader = await connect();
		try {
			const run = runMigrations(MIGRATIONS).catch((error: unknown) => error);
			await waitUntilBlocked();
			const started = Date.now();
			await reader.query("SELECT count(*) FROM deployment");
			expect(Date.now() - started).toBeLessThan(LOCK_TIMEOUT_MS + 1000);
			expect(await run).toMatchObject({ cause: { code: "55P03" } });
			expect(Date.now() - started).toBeLessThan(LOCK_TIMEOUT_MS + 1000);
			expect(await ledger()).toEqual(before);
			expect(await added()).toEqual([]);
		} finally {
			await reader.end();
			await holder.end();
			await admin.query(`ALTER DATABASE ${rows[0].name} RESET lock_timeout`);
		}

		await runMigrations(MIGRATIONS);
		expect(await ledger()).toEqual(names);
		expect(await added()).toEqual(ALL_ADDED);
	}, 30_000);

	test.each([
		["a lock timeout", "ALTER TABLE busy ADD COLUMN name text"],
		["a refused NOWAIT", "LOCK TABLE busy IN ACCESS EXCLUSIVE MODE NOWAIT"],
		["a lock timeout at COMMIT", "INSERT INTO deferring VALUES (1)"],
	])(
		"run once and apply nothing after %s",
		async (_, statement) => {
			const before = await ledger();
			// A sequence keeps its value when the transaction is rolled back.
			const folder = migrationFolder(
				"29990101000000_synthetic",
				`SELECT nextval('attempts');--> statement-breakpoint\n${statement};`,
			);
			const holder = await holdTable("busy");
			try {
				await expect(runMigrations(folder)).rejects.toMatchObject({
					cause: { code: "55P03" },
				});
			} finally {
				await holder.end();
			}
			const { rows } = await admin.query("SELECT nextval('attempts')::int");
			expect(rows).toEqual([{ nextval: 2 }]);
			expect(await ledger()).toEqual(before);
			const { rowCount } = await admin.query("SELECT 1 FROM deferring");
			expect(rowCount).toBe(0);
		},
		30_000,
	);

	test("report any other failure and roll back", async () => {
		const before = await ledger();
		await admin.query(
			"ALTER TABLE email_domain ADD COLUMN receive_only_status text",
		);
		await expect(runMigrations(MIGRATIONS)).rejects.toMatchObject({
			cause: { code: "42701" },
		});
		expect(await ledger()).toEqual(before);
		expect(await added()).toEqual(["email_domain.receive_only_status"]);
	});
});

describe("instances that start together", () => {
	test("migrate once", async () => {
		await Promise.all([runMigrations(MIGRATIONS), runMigrations(MIGRATIONS)]);
		expect(await ledger()).toEqual(names);
		expect(await added()).toEqual(ALL_ADDED);
	});

	test("wait for their turn longer than for a table", async () => {
		const other = await connect();
		await other.query(TAKE_TURN);
		const run = runMigrations(MIGRATIONS);
		await waitUntilBlocked();
		await new Promise((resolve) => setTimeout(resolve, LOCK_TIMEOUT_MS + 500));
		expect(await added()).toEqual([]);
		await other.end();
		await run;
		expect(await ledger()).toEqual(names);
	}, 30_000);

	test("give up before migrating when their turn does not come", async () => {
		const before = await ledger();
		const other = await connect();
		try {
			await other.query(TAKE_TURN);
			const started = Date.now();
			await expect(runMigrations(MIGRATIONS)).rejects.toMatchObject({
				code: "55P03",
			});
			expect(Date.now() - started).toBeLessThan(TURN_TIMEOUT_MS + 2000);
		} finally {
			await other.end();
		}
		expect(await ledger()).toEqual(before);
		expect(await added()).toEqual([]);
	}, 30_000);
});

describe("the merged migrations", () => {
	test("run in one transaction and raise the limit only where known", async () => {
		await withEmptyDatabase(async (_, client) => {
			expect(await controlCommands(client, MIGRATIONS)).toEqual([
				["BEGIN", "begin"],
				["SET", RAISING_STATEMENT],
				["lock_timeout is 10s", RAISING_STATEMENT],
				["COMMIT", "commit"],
			]);
			expect(mentionLockLimit(MIGRATIONS)).toEqual([]);
			expect(await ledger(client)).toEqual(names);
		});
	}, 60_000);

	test.each([
		["/* comment */ COMMIT;", ["COMMIT"]],
		["CREATE TABLE a (); -- x\n/* y */ END; CREATE TABLE b ();", ["COMMIT"]],
		["/* comment */ ROLLBACK;", ["ROLLBACK"]],
		["SELECT 'COMMIT;'; -- ROLLBACK;", []],
	])(
		"are checked by the commands the server ran: %j",
		async (sql, expected) => {
			await withEmptyDatabase(async (_, client) => {
				const commands = await controlCommands(
					client,
					migrationFolder("29990101000000_synthetic", sql),
				);
				expect(commands.map(([command]) => command)).toEqual([
					"BEGIN",
					...expected,
					"COMMIT",
				]);
			});
		},
	);

	// The last three end with the transaction, so the limit is back after it.
	test.each([
		["SELECT set_config('lock_timeout', '0', false);", false],
		["SELECT set_config('lock_timeout', '0', true);", true],
		["/* comment */ SET LOCAL lock_timeout = 0;", true],
		[
			"DO $$ BEGIN PERFORM set_config('lock_' || 'timeout', '0', true); END $$;",
			true,
		],
	])("are checked by the limit in effect: %j", async (sql, restored) => {
		await withEmptyDatabase(async (_, client) => {
			const commands = await controlCommands(
				client,
				migrationFolder("29990101000000_synthetic", sql),
			);
			expect(commands).toContainEqual(["lock_timeout is 0", sql]);
			const { rows } = await client.query("SHOW lock_timeout");
			expect(rows).toEqual([{ lock_timeout: restored ? "2s" : "0" }]);
		});
	});

	test("are checked for a limit changed and restored in one statement", () => {
		const name = "29990101000000_synthetic";
		const folder = migrationFolder(
			name,
			"SET LOCAL LOCK_TIMEOUT = 0; SELECT 1; SET LOCAL lock_timeout = '2s';",
		);
		mkdirSync(join(folder, RAISES_LIMIT));
		writeFileSync(
			join(folder, RAISES_LIMIT, "migration.sql"),
			`${RAISING_STATEMENT}\n${RAISING_STATEMENT}`,
		);
		expect(mentionLockLimit(folder)).toEqual([RAISES_LIMIT, name]);
	});

	test("from before the raised limit wait up to 10 seconds, once", async () => {
		const folder = temporaryFolder();
		const earlier = readdirSync(MIGRATIONS).filter(
			(name) => name < RAISES_LIMIT,
		);
		for (const name of earlier) {
			cpSync(join(MIGRATIONS, name), join(folder, name), { recursive: true });
		}
		await withEmptyDatabase(async (connectionString, client) => {
			vi.stubEnv("DATABASE_URL", connectionString);
			await runMigrations(folder);
			expect(await ledger(client)).toEqual(earlier);

			const holder = await holdTable("deployment", connectionString);
			try {
				const run = runMigrations(MIGRATIONS).catch((error: unknown) => error);
				await waitUntilBlocked(client);
				const started = Date.now();
				expect(await run).toMatchObject({ cause: { code: "55P03" } });
				const waited = Date.now() - started;
				expect(waited).toBeGreaterThan(LOCK_TIMEOUT_MS + 1000);
				expect(waited).toBeLessThan(RAISED_TIMEOUT_MS + 2000);
				expect(await ledger(client)).toEqual(earlier);
			} finally {
				await holder.end();
			}

			await runMigrations(MIGRATIONS);
			expect(await ledger(client)).toEqual(names);
		});
	}, 60_000);
});
