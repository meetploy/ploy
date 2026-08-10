import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import { createThrottledErrorLogger, logger } from "@meetploy/logger";

import { relations } from "./relations.js";

// Single shared pool for all database connections within this process.
// Note: each Node process that imports this module gets its own pool instance,
// so keep max low to avoid exhausting PostgreSQL's connection limit across services.
export const pool = new Pool({
	connectionString:
		process.env.DATABASE_URL ?? "postgres://postgres:pw@localhost:5433/ploy",
	// Connection pool limits and timeouts
	max: parseInt(process.env.DB_POOL_MAX ?? "5", 10), // Maximum connections per process (default 5)
	min: parseInt(process.env.DB_POOL_MIN ?? "0", 10), // Minimum idle connections (default 0, connect on demand)
	idleTimeoutMillis: 30000, // Close idle connections after 30 seconds
	connectionTimeoutMillis: 10000, // Fail to connect after 10 seconds
	statement_timeout: 60000, // Kill queries after 60 seconds
	// Keep-alive settings to maintain persistent connections
	keepAlive: true,
	keepAliveInitialDelayMillis: 10000, // Send keepalive probes after 10s idle
	allowExitOnIdle: false, // Prevent process exit when connections are idle
});

// Log pool errors to help diagnose connection issues. An unreachable database
// emits one of these per pooled client, repeatedly, for as long as the outage
// lasts, so the stream is throttled: the first error and a heartbeat every few
// minutes stay at `error`, the rest are demoted to `warn`.
const poolErrorLogger = createThrottledErrorLogger(logger);

pool.on("error", (err) => {
	poolErrorLogger.fail("Unexpected database pool error", { err });
});

// Log when pool connects (trace level to avoid noise in production)
pool.on("connect", () => {
	logger.trace("New database connection established");
});

// Log when connections are removed from pool
pool.on("remove", () => {
	logger.trace("Database connection removed from pool");
});

export const db = drizzle({
	client: pool,
	casing: "snake_case",
	relations,
});

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Run a write inside a transaction with a bounded per-statement timeout.
 *
 * The pool has a global 60s statement_timeout, which is far too long for
 * high-frequency batch processors: a single slow or lock-contended query would
 * pin one of the few pooled connections for up to a minute and starve the rest
 * of the process. Scoping a short timeout here makes such a query fail fast and
 * release its connection immediately, so the work is retried later instead of
 * cascading into a process-wide slowdown.
 */
export async function withStatementTimeout<T>(
	timeoutMs: number,
	fn: (tx: DbTransaction) => Promise<T>,
): Promise<T> {
	return await db.transaction(async (tx) => {
		await tx.execute(
			sql.raw(`SET LOCAL statement_timeout = ${String(Math.floor(timeoutMs))}`),
		);
		return await fn(tx);
	});
}

export async function closeDatabase(): Promise<void> {
	try {
		await pool.end();
		logger.info("Database connection pool closed");
	} catch (error) {
		logger.error(
			"Error closing database connection pool",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}
