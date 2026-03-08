import { logger } from "@meetploy/logger";

/**
 * Service for interacting with databases via the DB service.
 */

const DB_URL = process.env.DB_URL ?? "http://localhost:4004";
const DB_FETCH_TIMEOUT_MS = Number(process.env.DB_FETCH_TIMEOUT_MS ?? 10000);
const DB_COMPONENT = "internal/services/db";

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

function formatDbRequestError(operation: string, error: unknown): Error {
	if (error instanceof Error) {
		if (error.name === "TimeoutError" || error.name === "AbortError") {
			return new Error(
				`[${DB_COMPONENT}] ${operation} timed out after ${DB_FETCH_TIMEOUT_MS}ms while calling ${DB_URL}`,
			);
		}
		return new Error(
			`[${DB_COMPONENT}] ${operation} request failed: ${error.message}`,
		);
	}
	return new Error(
		`[${DB_COMPONENT}] ${operation} request failed: ${String(error)}`,
	);
}

async function callDbService(
	operation: string,
	body: Record<string, unknown>,
): Promise<Response> {
	try {
		return await fetch(`${DB_URL}/`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(DB_FETCH_TIMEOUT_MS),
		});
	} catch (error) {
		const wrappedError = formatDbRequestError(operation, error);
		logger.error("DB service request failed", {
			component: DB_COMPONENT,
			operation,
			error: wrappedError.message,
		});
		throw wrappedError;
	}
}

/**
 * Execute a SELECT query and return the results.
 */
async function query<T>(
	databaseId: string,
	sql: string,
	params?: unknown[],
): Promise<T[]> {
	const response = await callDbService("query", {
		databaseId,
		method: "prepare",
		query: sql,
		params,
	});

	if (!response.ok) {
		const errorText = await response.text();
		logger.error("DB query failed", { databaseId, sql, error: errorText });
		throw new Error(`[${DB_COMPONENT}] DB query failed: ${errorText}`);
	}

	const result = (await response.json()) as DBResult<T> | DBErrorResponse;

	if (!result.success) {
		const errorMsg = (result as DBErrorResponse).error;
		logger.error("DB query error", { databaseId, sql, error: errorMsg });
		throw new Error(`[${DB_COMPONENT}] DB query error: ${errorMsg}`);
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
	const response = await callDbService("execute", {
		databaseId,
		method: "prepare",
		query: sql,
		params,
	});

	if (!response.ok) {
		const errorText = await response.text();
		logger.error("DB execute failed", { databaseId, sql, error: errorText });
		throw new Error(`[${DB_COMPONENT}] DB execute failed: ${errorText}`);
	}

	const result = (await response.json()) as DBResult | DBErrorResponse;

	if (!result.success) {
		const errorMsg = (result as DBErrorResponse).error;
		logger.error("DB execute error", { databaseId, sql, error: errorMsg });
		throw new Error(`[${DB_COMPONENT}] DB execute error: ${errorMsg}`);
	}
}

/**
 * Execute raw SQL (multiple statements, DDL operations).
 */
async function exec(databaseId: string, sql: string): Promise<void> {
	const response = await callDbService("exec", {
		databaseId,
		method: "exec",
		query: sql,
	});

	if (!response.ok) {
		const errorText = await response.text();
		logger.error("DB exec failed", { databaseId, error: errorText });
		throw new Error(`[${DB_COMPONENT}] DB exec failed: ${errorText}`);
	}

	const result = (await response.json()) as DBResult | DBErrorResponse;

	if (!result.success) {
		const errorMsg = (result as DBErrorResponse).error;
		logger.error("DB exec error", { databaseId, error: errorMsg });
		throw new Error(`[${DB_COMPONENT}] DB exec error: ${errorMsg}`);
	}
}

export const dbService = {
	query,
	execute,
	exec,
};
