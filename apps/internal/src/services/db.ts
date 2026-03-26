import { logger } from "@meetploy/logger";

/**
 * Service for interacting with databases via the DB service.
 */

const DB_URL = process.env.DB_URL ?? "http://localhost:4004";

interface DBResult<T = unknown> {
	results: T[];
	success: boolean;
	meta: {
		duration: number;
		rows_read: number;
		rows_written: number;
	};
}

interface DBErrorResponse {
	success: false;
	error: string;
}

/**
 * Execute a SELECT query and return the results.
 */
async function query<T>(
	databaseId: string,
	sql: string,
	params?: unknown[],
): Promise<T[]> {
	const response = await fetch(`${DB_URL}/`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			databaseId,
			method: "prepare",
			query: sql,
			params,
		}),
	});

	if (!response.ok) {
		const errorText = await response.text();
		logger.error("DB query failed", { databaseId, sql, error: errorText });
		throw new Error(`DB query failed: ${errorText}`);
	}

	const result = (await response.json()) as DBResult<T> | DBErrorResponse;

	if (!result.success) {
		const errorMsg = (result as DBErrorResponse).error;
		logger.error("DB query error", { databaseId, sql, error: errorMsg });
		throw new Error(`DB query error: ${errorMsg}`);
	}

	return result.results;
}

/**
 * Execute an INSERT/UPDATE/DELETE query.
 */
async function execute(
	databaseId: string,
	sql: string,
	params?: unknown[],
): Promise<void> {
	const response = await fetch(`${DB_URL}/`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			databaseId,
			method: "prepare",
			query: sql,
			params,
		}),
	});

	if (!response.ok) {
		const errorText = await response.text();
		logger.error("DB execute failed", { databaseId, sql, error: errorText });
		throw new Error(`DB execute failed: ${errorText}`);
	}

	const result = (await response.json()) as DBResult | DBErrorResponse;

	if (!result.success) {
		const errorMsg = (result as DBErrorResponse).error;
		logger.error("DB execute error", { databaseId, sql, error: errorMsg });
		throw new Error(`DB execute error: ${errorMsg}`);
	}
}

/**
 * Execute raw SQL (multiple statements, DDL operations).
 */
async function exec(databaseId: string, sql: string): Promise<void> {
	const response = await fetch(`${DB_URL}/`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			databaseId,
			method: "exec",
			query: sql,
		}),
	});

	if (!response.ok) {
		const errorText = await response.text();
		logger.error("DB exec failed", { databaseId, error: errorText });
		throw new Error(`DB exec failed: ${errorText}`);
	}

	const result = (await response.json()) as DBResult | DBErrorResponse;

	if (!result.success) {
		const errorMsg = (result as DBErrorResponse).error;
		logger.error("DB exec error", { databaseId, error: errorMsg });
		throw new Error(`DB exec error: ${errorMsg}`);
	}
}

export const dbService = {
	query,
	execute,
	exec,
};
