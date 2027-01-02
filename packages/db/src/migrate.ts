import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";

import { logger } from "@meetploy/logger";

// Waiting for another instance blocks no query, so it may take a while.
export const TURN_TIMEOUT_MS = 10_000;
// Queries that arrive while a migration waits for a table lock queue behind it.
export const LOCK_TIMEOUT_MS = 2000;

/**
 * Applies all pending migrations in one transaction, on a connection whose lock
 * waits are limited. Nothing is tried again here: a failure inside or at the end
 * of the transaction does not prove that a second run is safe.
 *
 * A restarted container is a new run. After a failure, go by the ledger and not
 * by the error: a failed rollback or disconnect can replace the first one.
 *
 * A migration must not end the transaction or change lock_timeout;
 * migrate.integration.spec.ts checks that.
 */
export async function runMigrations(
	migrationsFolder = "./migrations", // we copy this in the dockerfile
): Promise<void> {
	const databaseUrl = process.env.DATABASE_URL;
	if (!databaseUrl?.trim()) {
		throw new Error(
			"DATABASE_URL must be explicitly set before running migrations",
		);
	}

	logger.info("Starting database migrations");

	const client = new Client({
		connectionString: databaseUrl,
		application_name: "ploy-migrations",
	});
	// A lost connection also rejects the query; unhandled, it ends the process.
	client.on("error", (error) => {
		logger.error("Database migration connection failed", error);
	});

	try {
		await client.connect();
		// Set after connecting, so that no lock_timeout from the URL, the role or
		// the database can lift the limits.
		await client.query(`SET lock_timeout = ${String(TURN_TIMEOUT_MS)}`);
		// One instance at a time; released with the connection.
		await client.query(
			"SELECT pg_advisory_lock(hashtextextended('ploy-migrations', 0))",
		);
		await client.query(`SET lock_timeout = ${String(LOCK_TIMEOUT_MS)}`);
		await migrate(drizzle({ client }), { migrationsFolder });
		logger.info("Database migrations completed successfully");
	} catch (error) {
		logger.error(
			"Database migration failed",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	} finally {
		await client.end();
	}
}
