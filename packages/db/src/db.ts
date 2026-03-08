import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import { logger } from "@meetploy/logger";

import { relations } from "./relations.js";

const DB_STATEMENT_TIMEOUT_MS = parseInt(
	process.env.DB_STATEMENT_TIMEOUT_MS ?? "8000",
	10,
);
const DB_QUERY_TIMEOUT_MS = parseInt(
	process.env.DB_QUERY_TIMEOUT_MS ?? String(DB_STATEMENT_TIMEOUT_MS + 1000),
	10,
);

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
	// Keep statement timeout below client query timeout so PostgreSQL is the first failure source.
	statement_timeout: DB_STATEMENT_TIMEOUT_MS,
	query_timeout: DB_QUERY_TIMEOUT_MS,
	// Keep-alive settings to maintain persistent connections
	keepAlive: true,
	keepAliveInitialDelayMillis: 10000, // Send keepalive probes after 10s idle
	allowExitOnIdle: false, // Prevent process exit when connections are idle
});

// Log pool errors to help diagnose connection issues
pool.on("error", (err) => {
	logger.error("Unexpected database pool error", err);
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
