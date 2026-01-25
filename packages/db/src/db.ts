import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import { logger } from "@meetploy/logger";

import { relations } from "./relations.js";

const pool = new Pool({
	connectionString:
		process.env.DATABASE_URL || "postgres://postgres:pw@localhost:5433/ploy",
	// Connection pool limits and timeouts
	max: 20, // Maximum number of connections in the pool
	idleTimeoutMillis: 30000, // Close idle connections after 30 seconds
	connectionTimeoutMillis: 10000, // Fail to connect after 10 seconds
	statement_timeout: 60000, // Kill queries after 60 seconds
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
