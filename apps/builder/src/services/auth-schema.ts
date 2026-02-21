import { logger } from "@meetploy/logger";

/**
 * SQL schema for Ploy Auth tables in D1 database.
 * These tables store user authentication data for deployed applications.
 */
export const AUTH_SCHEMA_SQL = `
-- Users table for storing application users
CREATE TABLE IF NOT EXISTS ploy_users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  metadata TEXT
);

-- Sessions for session-based authentication
CREATE TABLE IF NOT EXISTS ploy_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES ploy_users(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  revoked INTEGER NOT NULL DEFAULT 0
);

-- Indexes for efficient lookups
CREATE INDEX IF NOT EXISTS idx_ploy_users_email ON ploy_users(email);
CREATE INDEX IF NOT EXISTS idx_ploy_sessions_user_id ON ploy_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_ploy_sessions_hash ON ploy_sessions(token_hash);
CREATE INDEX IF NOT EXISTS idx_ploy_sessions_expires ON ploy_sessions(expires_at);
`;

/**
 * Initializes the auth schema in a D1 database.
 * This creates the ploy_users and ploy_sessions tables if they don't exist.
 *
 * @param databaseId The ID of the D1 database to initialize
 * @param dbServiceUrl The URL of the D1 service (from environment)
 */
export async function initializeAuthSchema(
	databaseId: string,
	dbServiceUrl: string,
): Promise<void> {
	logger.info("Initializing auth schema in D1 database", { databaseId });

	try {
		const response = await fetch(`${dbServiceUrl}/`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				databaseId,
				method: "exec",
				query: AUTH_SCHEMA_SQL,
			}),
		});

		if (!response.ok) {
			const errorText = await response.text();
			throw new Error(`Failed to initialize auth schema: ${errorText}`);
		}

		const result: unknown = await response.json();
		logger.info("Auth schema initialized successfully", {
			databaseId,
			result: result as Record<string, unknown>,
		});
	} catch (error) {
		logger.error(
			"Failed to initialize auth schema",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}
