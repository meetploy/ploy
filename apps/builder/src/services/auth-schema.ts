import { logger } from "@meetploy/logger";
import { authSchemaSql } from "@meetploy/tools/auth";

import { execDatabaseQuery, waitForDatabaseReady } from "./db-service.js";

export const AUTH_SCHEMA_SQL = authSchemaSql();

/**
 * Initializes the auth schema in a database.
 * Creates the ploy_users, ploy_sessions, ploy_identities, ploy_passkeys and
 * ploy_tokens tables if they don't exist.
 *
 * @param databaseId The ID of the database to initialize
 * @param dbServiceUrl The URL of the DB service (from environment)
 */
export async function initializeAuthSchema(
	databaseId: string,
	dbServiceUrl: string,
): Promise<void> {
	logger.info("Initializing auth schema in DB database", { databaseId });

	try {
		await waitForDatabaseReady(databaseId, dbServiceUrl);
		const result = await execDatabaseQuery(
			{
				databaseId,
				query: AUTH_SCHEMA_SQL,
			},
			dbServiceUrl,
		);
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
