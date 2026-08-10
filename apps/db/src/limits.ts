import { logger } from "@meetploy/logger";

// Per-statement and per-batch caps. Cloudflare D1 enforces 100 bound params,
// 100 KB of SQL text, and a small batch ceiling because every call is an RPC
// across multi-tenant infra. Ploy runs SQLite in-process so we default to far
// higher caps; operators can tighten or loosen via env vars.
export const DEFAULT_MAX_SQL_LENGTH_BYTES = 1048576; // 1 MB (D1: 100 KB)
export const DEFAULT_MAX_SQL_BOUND_PARAMS = 10000; // (D1: 100)
export const DEFAULT_MAX_BATCH_STATEMENTS = 1000;

export interface DbLimits {
	maxSqlLengthBytes: number;
	maxSqlBoundParams: number;
	maxBatchStatements: number;
}

export class DbLimitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DbLimitError";
	}
}

function parseLimit(
	value: string | undefined,
	fallback: number,
	envVar: string,
): number {
	if (value === undefined || value.trim() === "") {
		return fallback;
	}

	const parsed = Number.parseInt(value, 10);
	if (Number.isFinite(parsed) && parsed > 0) {
		return parsed;
	}

	logger.warn("Invalid DB limit configuration, using fallback", {
		envVar,
		value,
		fallback,
	});
	return fallback;
}

export function getDbLimits(env: NodeJS.ProcessEnv = process.env): DbLimits {
	return {
		maxSqlLengthBytes: parseLimit(
			env.DB_MAX_SQL_LENGTH_BYTES,
			DEFAULT_MAX_SQL_LENGTH_BYTES,
			"DB_MAX_SQL_LENGTH_BYTES",
		),
		maxSqlBoundParams: parseLimit(
			env.DB_MAX_SQL_BOUND_PARAMS,
			DEFAULT_MAX_SQL_BOUND_PARAMS,
			"DB_MAX_SQL_BOUND_PARAMS",
		),
		maxBatchStatements: parseLimit(
			env.DB_MAX_BATCH_STATEMENTS,
			DEFAULT_MAX_BATCH_STATEMENTS,
			"DB_MAX_BATCH_STATEMENTS",
		),
	};
}

export function validateStatement(
	query: string,
	params: unknown[] | undefined,
	limits: DbLimits = getDbLimits(),
): void {
	const byteLength = Buffer.byteLength(query, "utf8");
	if (byteLength > limits.maxSqlLengthBytes) {
		throw new DbLimitError(
			`SQL statement of ${byteLength} bytes exceeds DB_MAX_SQL_LENGTH_BYTES (${limits.maxSqlLengthBytes})`,
		);
	}
	if (params && params.length > limits.maxSqlBoundParams) {
		throw new DbLimitError(
			`Statement with ${params.length} bound params exceeds DB_MAX_SQL_BOUND_PARAMS (${limits.maxSqlBoundParams})`,
		);
	}
}

export function validateBatch(
	statements: Array<{ query: string; params?: unknown[] }> | undefined,
	limits: DbLimits = getDbLimits(),
): void {
	if (!statements) return;

	if (statements.length > limits.maxBatchStatements) {
		throw new DbLimitError(
			`Batch of ${statements.length} statements exceeds DB_MAX_BATCH_STATEMENTS (${limits.maxBatchStatements})`,
		);
	}

	for (const statement of statements) {
		validateStatement(statement.query, statement.params, limits);
	}
}
