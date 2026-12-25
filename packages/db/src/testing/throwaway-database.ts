import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";

/**
 * Creates a migrated database of its own for specs of code that works on every
 * row it finds, which would interfere with specs running in parallel. Sets
 * DATABASE_URL, so call it before `@meetploy/db` is loaded (`vi.hoisted`).
 * Close the pool before dropping the database.
 */
export async function createThrowawayDatabase(): Promise<{
	drop: () => Promise<void>;
	/** Takes an advisory lock outside of the pool; returns its release. */
	holdLock: (key: number) => Promise<() => Promise<void>>;
}> {
	const url = new URL(
		process.env.DATABASE_URL ?? "postgres://postgres:pw@localhost:5433/ploy",
	);
	if (!["127.0.0.1", "localhost"].includes(url.hostname)) {
		throw new Error("Throwaway databases are only created on a local server");
	}
	const adminUrl = url.toString();
	const name = `ploy_spec_${randomUUID().replaceAll("-", "")}`;
	const asAdmin = async (run: (client: Client) => Promise<void>) => {
		const client = new Client({ connectionString: adminUrl });
		await client.connect();
		try {
			await run(client);
		} finally {
			await client.end();
		}
	};
	const drop = async () =>
		await asAdmin(async (client) => {
			await client.query(`DROP DATABASE ${name} (FORCE)`);
		});

	url.pathname = `/${name}`;
	await asAdmin(async (client) => {
		// Migrating from scratch takes thousands of locks in one transaction. Two
		// at a time can exhaust the server's lock table, so specs take turns.
		await client.query(
			"SELECT pg_advisory_lock(hashtextextended('throwaway-database', 0))",
		);
		await client.query(`CREATE DATABASE ${name}`);
		const migrationDb = drizzle({
			connection: { connectionString: url.toString() },
		});
		try {
			await migrate(migrationDb, {
				migrationsFolder: fileURLToPath(
					new URL("../../migrations", import.meta.url),
				),
			});
		} catch (error) {
			await migrationDb.$client.end();
			await client.query(`DROP DATABASE ${name} (FORCE)`);
			throw error;
		}
		await migrationDb.$client.end();
	});
	process.env.DATABASE_URL = url.toString();
	const holdLock = async (key: number) => {
		const client = new Client({ connectionString: url.toString() });
		await client.connect();
		await client.query("SELECT pg_advisory_lock($1)", [key]);
		return async () => await client.end();
	};
	return { drop, holdLock };
}
