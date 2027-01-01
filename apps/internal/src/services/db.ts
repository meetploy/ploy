import {
	diagnosticCauseCode,
	withDiagnosticCause,
} from "@meetploy/instrumentation";
import { getRequestLogContext, logger, requestLogMode } from "@meetploy/logger";
import {
	DB_BUDGETS_MS,
	dbRequestBudget,
	REQUEST_LOGS_HEADER,
} from "@meetploy/shared";

/**
 * Service for interacting with databases via the DB service.
 */

/** How long the first try of a repeatable write waits. The second gets the rest. */
const REPEATABLE_WRITE_FIRST_TRY_MS = 3_000;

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
	budgetMs: number = DB_BUDGETS_MS.platform,
): Promise<Response> {
	const { requestId, attemptId } = getRequestLogContext();
	const budget = dbRequestBudget(budgetMs);
	try {
		return await fetch(`${DB_URL}/`, {
			method: "POST",
			signal: budget.signal,
			headers: {
				"Content-Type": "application/json",
				...budget.headers,
				...(requestId ? { "X-Request-Id": requestId } : {}),
				...(attemptId ? { "X-Ploy-Attempt-Id": attemptId } : {}),
				...(requestLogMode() === "full"
					? {}
					: { [REQUEST_LOGS_HEADER]: "off" }),
			},
			body: JSON.stringify(body),
		});
	} catch (error) {
		throw withDiagnosticCause(
			error instanceof Error ? error : new Error(String(error)),
			"db",
			budget.signal.aborted ? "timeout" : "connection_failed",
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
	budgetMs?: number,
): Promise<void> {
	const response = await requestDatabase(
		{
			databaseId,
			method: "prepare",
			query: sql,
			params,
		},
		budgetMs,
	);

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

function gotNoAnswer(error: unknown): boolean {
	const code = diagnosticCauseCode(error);
	return (
		code === "timeout" ||
		code === "connection_failed" ||
		// The time ran out while the answer was being read.
		(error instanceof Error && error.name === "TimeoutError")
	);
}

/**
 * Execute a write that has the same effect when it runs twice, with the same
 * parameters. Without an answer it may or may not have been applied, so it is
 * sent once more, in what is left of the budget of one write and not at all when
 * nothing is left. A write that was refused is not repeated.
 */
async function executeRepeatable(
	databaseId: string,
	sql: string,
	params?: unknown[],
): Promise<void> {
	const startedAt = performance.now();
	try {
		await execute(databaseId, sql, params, REPEATABLE_WRITE_FIRST_TRY_MS);
	} catch (error) {
		if (!gotNoAnswer(error)) {
			throw error;
		}
		const remainingMs = Math.floor(
			DB_BUDGETS_MS.platform - (performance.now() - startedAt),
		);
		if (remainingMs <= 0) {
			throw error;
		}
		logger.warn("Repeating unanswered DB write", { databaseId, remainingMs });
		await execute(databaseId, sql, params, remainingMs);
	}
}

/**
 * Execute raw SQL (multiple statements, DDL operations).
 *
 * Creates the auth tables. Requests share that work and it may outlast the one
 * that started it, so it gets a longer budget than a query.
 */
async function exec(databaseId: string, sql: string): Promise<void> {
	const response = await requestDatabase(
		{
			databaseId,
			method: "exec",
			query: sql,
		},
		DB_BUDGETS_MS.console,
	);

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
	executeRepeatable,
	exec,
};
