import { logger } from "@meetploy/logger";
import { authSchemaSql, migrateAuthSchema } from "@meetploy/tools/auth";

import {
	execDatabaseQuery,
	prepareDatabaseQuery,
	waitForDatabaseReady,
} from "./db-service.js";

export const AUTH_SCHEMA_SQL = authSchemaSql();

/**
 * Initializes the auth schema in a database.
 * Creates the ploy_users, ploy_sessions, ploy_identities, ploy_passkeys and
 * ploy_tokens tables if they don't exist, and adds columns that existing
 * tables are missing.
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
		await migrateAuthSchema({
			query: async <T>(query: string) =>
				(await prepareDatabaseQuery<T>({ databaseId, query }, dbServiceUrl))
					.results,
			exec: async (query) => {
				await execDatabaseQuery({ databaseId, query }, dbServiceUrl);
			},
		});
		logger.info("Auth schema initialized successfully", { databaseId });
	} catch (error) {
		logger.error(
			"Failed to initialize auth schema",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}
