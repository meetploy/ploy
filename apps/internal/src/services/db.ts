import { withDiagnosticCause } from "@meetploy/instrumentation";
import { logger, getRequestLogContext } from "@meetploy/logger";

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

async function requestDatabase(
	body: Record<string, unknown>,
): Promise<Response> {
	const { requestId, attemptId } = getRequestLogContext();
	try {
		return await fetch(`${DB_URL}/`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(requestId ? { "X-Request-Id": requestId } : {}),
				...(attemptId ? { "X-Ploy-Attempt-Id": attemptId } : {}),
			},
			body: JSON.stringify(body),
		});
	} catch (error) {
		throw withDiagnosticCause(
			error instanceof Error ? error : new Error(String(error)),
			"db",
			"connection_failed",
		);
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
	const response = await requestDatabase({
		databaseId,
		method: "prepare",
		query: sql,
		params,
	});

	if (!response.ok) {
		const errorText = await response.text();
		logger.error("DB query failed", { databaseId, sql, error: errorText });
		throw withDiagnosticCause(
			new Error(`DB query failed: ${errorText}`),
			"db",
			response.headers.get("X-Ploy-Error-Code"),
		);
	}

	const result = (await response.json()) as DBResult<T> | DBErrorResponse;

	if (!result.success) {
		const errorMsg = (result as DBErrorResponse).error;
		logger.error("DB query error", { databaseId, sql, error: errorMsg });
		throw withDiagnosticCause(
			new Error(`DB query error: ${errorMsg}`),
			"db",
			response.headers.get("X-Ploy-Error-Code"),
		);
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
	const response = await requestDatabase({
		databaseId,
		method: "prepare",
		query: sql,
		params,
	});

	if (!response.ok) {
		const errorText = await response.text();
		logger.error("DB execute failed", { databaseId, sql, error: errorText });
		throw withDiagnosticCause(
			new Error(`DB execute failed: ${errorText}`),
			"db",
			response.headers.get("X-Ploy-Error-Code"),
		);
	}

	const result = (await response.json()) as DBResult | DBErrorResponse;

	if (!result.success) {
		const errorMsg = (result as DBErrorResponse).error;
		logger.error("DB execute error", { databaseId, sql, error: errorMsg });
		throw withDiagnosticCause(
			new Error(`DB execute error: ${errorMsg}`),
			"db",
			response.headers.get("X-Ploy-Error-Code"),
		);
	}
}

/**
 * Execute raw SQL (multiple statements, DDL operations).
 */
async function exec(databaseId: string, sql: string): Promise<void> {
	const response = await requestDatabase({
		databaseId,
		method: "exec",
		query: sql,
	});

	if (!response.ok) {
		const errorText = await response.text();
		logger.error("DB exec failed", { databaseId, error: errorText });
		throw withDiagnosticCause(
			new Error(`DB exec failed: ${errorText}`),
			"db",
			response.headers.get("X-Ploy-Error-Code"),
		);
	}

	const result = (await response.json()) as DBResult | DBErrorResponse;

	if (!result.success) {
		const errorMsg = (result as DBErrorResponse).error;
		logger.error("DB exec error", { databaseId, error: errorMsg });
		throw withDiagnosticCause(
			new Error(`DB exec error: ${errorMsg}`),
			"db",
			response.headers.get("X-Ploy-Error-Code"),
		);
	}
}

export const dbService = {
	query,
	execute,
	exec,
};
