import { fileURLToPath } from "node:url";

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

import {
	LOCK_TIMEOUT_MS,
	MAX_ATTEMPTS,
	RETRY_DELAY_MS,
	runMigrations,
} from "./migrate.js";
import { createThrowawayDatabase } from "./testing/throwaway-database.js";

const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
const PENDING = [
	"20270101164321_deployment_kind",
	"20270101215109_email_domain_receive_only",
];
const BUDGET_MS =
	MAX_ATTEMPTS * LOCK_TIMEOUT_MS + (MAX_ATTEMPTS - 1) * RETRY_DELAY_MS;

const originalUrl = process.env.DATABASE_URL;
let url: string;
let drop: () => Promise<void>;
let admin: Client;
let names: string[];

async function connect(): Promise<Client> {
	const client = new Client({ connectionString: url });
	await client.connect();
	return client;
}

async function ledger(): Promise<string[]> {
	const { rows } = await admin.query<{ name: string }>(
		"SELECT name FROM drizzle.__drizzle_migrations ORDER BY name",
	);
	return rows.map((row) => row.name);
}

/** What the two pending migrations add. */
async function added(): Promise<string[]> {
	const { rows } = await admin.query<{ name: string }>(`
		SELECT table_name || '.' || column_name AS name
		FROM information_schema.columns
		WHERE (table_name, column_name) IN
			(('deployment', 'kind'), ('email_domain', 'receive_only_status'))
		UNION ALL
		SELECT conname FROM pg_constraint
		WHERE conname = 'email_domain_receive_only_check' AND convalidated
		ORDER BY name
	`);
	return rows.map((row) => row.name);
}
const ALL_ADDED = [
	"deployment.kind",
	"email_domain_receive_only_check",
	"email_domain.receive_only_status",
].sort();

async function sessions(waiting: boolean): Promise<number> {
	const { rowCount } = await admin.query(
		`SELECT 1 FROM pg_stat_activity
		WHERE datname = current_database() AND application_name = 'ploy-migrations'
			AND ($1 = false OR wait_event_type = 'Lock')`,
		[waiting],
	);
	return rowCount ?? 0;
}

async function waitUntilBlocked(): Promise<void> {
	await vi.waitFor(async () => expect(await sessions(true)).toBe(1), {
		timeout: 10_000,
		interval: 20,
	});
}

/** An open transaction that has read `deployment`. */
async function holdDeployment(): Promise<Client> {
	const client = await connect();
	await client.query("BEGIN");
	await client.query("SELECT count(*) FROM deployment");
	return client;
}

beforeAll(async () => {
	({ drop } = await createThrowawayDatabase());
	url = process.env.DATABASE_URL!;
	admin = await connect();
	names = await ledger();
}, 120_000);

afterAll(async () => {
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
	expect(await ledger()).toHaveLength(names.length - PENDING.length);
	expect(await added()).toEqual([]);
});

afterEach(() => vi.unstubAllEnvs());

describe("migrations on a busy database", () => {
	test("give up in bounded time, leave nothing behind and apply later", async () => {
		const before = await ledger();
		const holder = await holdDeployment();
		const reader = await connect();
		try {
			const started = Date.now();
			const run = runMigrations(MIGRATIONS).catch((error: unknown) => error);
			await waitUntilBlocked();

			const readStarted = Date.now();
			await reader.query("SELECT count(*) FROM deployment");
			expect(Date.now() - readStarted).toBeLessThan(LOCK_TIMEOUT_MS + 1000);

			expect(await run).toMatchObject({ cause: { code: "55P03" } });
			expect(Date.now() - started).toBeLessThan(BUDGET_MS + 5000);
			expect(await ledger()).toEqual(before);
			expect(await added()).toEqual([]);
			await vi.waitFor(async () => expect(await sessions(false)).toBe(0));
		} finally {
			await reader.end();
			await holder.end();
		}

		await runMigrations(MIGRATIONS);
		expect(await ledger()).toEqual(names);
		expect(await added()).toEqual(ALL_ADDED);
	}, 60_000);

	test("retry after a blocked attempt, whatever timeout the database sets", async () => {
		const { rows } = await admin.query<{ name: string }>(
			"SELECT current_database() AS name",
		);
		await admin.query(`ALTER DATABASE ${rows[0].name} SET lock_timeout = 0`);
		const unbounded = new URL(url);
		unbounded.searchParams.set("lock_timeout", "0");
		unbounded.searchParams.set("options", "-c lock_timeout=0");
		vi.stubEnv("DATABASE_URL", unbounded.toString());
		const holder = await holdDeployment();
		try {
			const run = runMigrations(MIGRATIONS);
			await waitUntilBlocked();
			await vi.waitFor(async () => expect(await sessions(false)).toBe(0), {
				timeout: LOCK_TIMEOUT_MS + 1000,
				interval: 20,
			});
			await holder.query("ROLLBACK");
			await run;
		} finally {
			await holder.end();
			await admin.query(`ALTER DATABASE ${rows[0].name} RESET lock_timeout`);
		}
		expect(await ledger()).toEqual(names);
		expect(await added()).toEqual(ALL_ADDED);
	}, 60_000);

	test("run once when two instances start together", async () => {
		await Promise.all([runMigrations(MIGRATIONS), runMigrations(MIGRATIONS)]);
		expect(await ledger()).toEqual(names);
		expect(await added()).toEqual(ALL_ADDED);
	}, 60_000);

	test("report any other failure at once and roll back", async () => {
		const before = await ledger();
		await admin.query(
			"ALTER TABLE email_domain ADD COLUMN receive_only_status text",
		);
		const started = Date.now();
		await expect(runMigrations(MIGRATIONS)).rejects.toMatchObject({
			cause: { code: "42701" },
		});
		expect(Date.now() - started).toBeLessThan(RETRY_DELAY_MS);
		expect(await ledger()).toEqual(before);
		expect(await added()).toEqual(["email_domain.receive_only_status"]);
	});
});
