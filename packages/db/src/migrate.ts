import { setTimeout as sleep } from "node:timers/promises";

import { DrizzleQueryError } from "drizzle-orm/errors";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client, DatabaseError } from "pg";

import { logger } from "@meetploy/logger";

// Queries that arrive while a migration waits for a table lock queue behind it,
// so it waits briefly, then lets them through before it tries again. Blocked on
// one lock, a run ends after about 14 seconds, before a liveness probe acts.
export const LOCK_TIMEOUT_MS = 2000;
export const RETRY_DELAY_MS = 2000;
export const MAX_ATTEMPTS = 4;

/**
 * Whether the server cancelled a lock wait. Drizzle reports the failed statement
 * only after its ROLLBACK succeeded, so nothing of the attempt is left. Lost
 * connections are never retried: their transaction may have been committed.
 */
function isLockTimeout(error: unknown): boolean {
	const cause = error instanceof DrizzleQueryError ? error.cause : error;
	return cause instanceof DatabaseError && cause.code === "55P03";
}

async function migrateOnce(
	connectionString: string,
	migrationsFolder: string,
): Promise<void> {
	const client = new Client({
		connectionString,
		application_name: "ploy-migrations",
	});
	// A lost connection also rejects the query; unhandled, it ends the process.
	client.on("error", (error) => {
		logger.error("Database migration connection failed", error);
	});
	try {
		await client.connect();
		// Set after connecting, so that no lock_timeout from the URL, the role or
		// the database can lift the limit.
		await client.query(`SET lock_timeout = ${String(LOCK_TIMEOUT_MS)}`);
		// One instance at a time; released with the connection.
		await client.query(
			"SELECT pg_advisory_lock(hashtextextended('ploy-migrations', 0))",
		);
		await migrate(drizzle({ client }), { migrationsFolder });
	} finally {
		await client.end();
	}
}

/**
 * Applies all pending migrations in one transaction. Only an attempt that timed
 * out waiting for a lock is repeated, on a new connection.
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

	for (let attempt = 1; ; attempt++) {
		try {
			await migrateOnce(databaseUrl, migrationsFolder);
			logger.info("Database migrations completed successfully");
			return;
		} catch (error) {
			if (attempt === MAX_ATTEMPTS || !isLockTimeout(error)) {
				logger.error(
					"Database migration failed",
					error instanceof Error ? error : new Error(String(error)),
				);
				throw error;
			}
			logger.warn("Database migration timed out waiting for a lock, retrying", {
				attempt,
				maxAttempts: MAX_ATTEMPTS,
			});
		}
		await sleep(RETRY_DELAY_MS);
	}
}
