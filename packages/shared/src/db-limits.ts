import {
	findForbiddenSqlStatement,
	splitSqlStatements,
} from "./sql-statements.js";
import { findUnsupportedVectorFunction } from "./vector.js";

// Per-statement and per-batch caps, defaulting to Cloudflare D1's limits so
// workers behave the same on Ploy as on D1, and so the emulator rejects
// oversized statements during development instead of at deploy time. Ploy runs
// SQLite in-process and has no RPC or multi-tenant fairness pressure, so
// operators can raise these freely via env vars.
export const DEFAULT_MAX_SQL_LENGTH_BYTES = 102400; // 100 KB, matching D1
export const DEFAULT_MAX_SQL_BOUND_PARAMS = 100; // matching D1
export const DEFAULT_MAX_BATCH_STATEMENTS = 100; // D1 documents no batch cap

// `exec` is the DDL channel: migrations arrive as one script holding many
// statements, so it gets its own, roomier caps. Each statement inside the
// script is still held to the per-statement limits above.
export const DEFAULT_MAX_EXEC_LENGTH_BYTES = 1048576; // 1 MB
export const DEFAULT_MAX_EXEC_STATEMENTS = 1000;

export interface DbLimits {
	maxSqlLengthBytes: number;
	maxSqlBoundParams: number;
	maxBatchStatements: number;
	maxExecLengthBytes: number;
	maxExecStatements: number;
}

export interface InvalidDbLimit {
	envVar: string;
	value: string;
	fallback: number;
}

export class DbLimitError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "DbLimitError";
	}
}

function parseLimit(
	value: string | undefined,
	fallback: number,
	envVar: string,
	onInvalid?: (invalid: InvalidDbLimit) => void,
): number {
	if (value === undefined || value.trim() === "") {
		return fallback;
	}

	const parsed = Number.parseInt(value, 10);
	if (Number.isFinite(parsed) && parsed > 0) {
		return parsed;
	}

	onInvalid?.({ envVar, value, fallback });
	return fallback;
}

/**
 * Resolves the configured limits, falling back to the defaults for any value
 * that is missing or not a positive integer. `onInvalid` is called for values
 * that were present but unusable so callers can log the misconfiguration.
 */
export function getDbLimits(
	env: Record<string, string | undefined> = process.env,
	onInvalid?: (invalid: InvalidDbLimit) => void,
): DbLimits {
	return {
		maxSqlLengthBytes: parseLimit(
			env.DB_MAX_SQL_LENGTH_BYTES,
			DEFAULT_MAX_SQL_LENGTH_BYTES,
			"DB_MAX_SQL_LENGTH_BYTES",
			onInvalid,
		),
		maxSqlBoundParams: parseLimit(
			env.DB_MAX_SQL_BOUND_PARAMS,
			DEFAULT_MAX_SQL_BOUND_PARAMS,
			"DB_MAX_SQL_BOUND_PARAMS",
			onInvalid,
		),
		maxBatchStatements: parseLimit(
			env.DB_MAX_BATCH_STATEMENTS,
			DEFAULT_MAX_BATCH_STATEMENTS,
			"DB_MAX_BATCH_STATEMENTS",
			onInvalid,
		),
		maxExecLengthBytes: parseLimit(
			env.DB_MAX_EXEC_LENGTH_BYTES,
			DEFAULT_MAX_EXEC_LENGTH_BYTES,
			"DB_MAX_EXEC_LENGTH_BYTES",
			onInvalid,
		),
		maxExecStatements: parseLimit(
			env.DB_MAX_EXEC_STATEMENTS,
			DEFAULT_MAX_EXEC_STATEMENTS,
			"DB_MAX_EXEC_STATEMENTS",
			onInvalid,
		),
	};
}

export function validateStatement(
	query: string,
	params: unknown[] | undefined,
	limits: DbLimits = getDbLimits(),
): void {
	const byteLength = new TextEncoder().encode(query).length;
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
	const forbidden = findForbiddenSqlStatement(query);
	if (forbidden) {
		throw new DbLimitError(
			`${forbidden} is not supported: a statement may only use its own database.`,
		);
	}
	const vectorIndexFunction = findUnsupportedVectorFunction(query);
	if (vectorIndexFunction) {
		throw new DbLimitError(
			`${vectorIndexFunction}() is not supported: Ploy databases use exact vector search. Order by vector_distance_cos() with a LIMIT instead.`,
		);
	}
}

/**
 * Validates an `exec` script: the whole payload against the exec caps, and
 * every statement it contains against the per-statement caps. Returns the
 * split statements so callers can reuse them instead of parsing twice.
 */
export function validateExec(
	query: string,
	limits: DbLimits = getDbLimits(),
): string[] {
	const byteLength = new TextEncoder().encode(query).length;
	if (byteLength > limits.maxExecLengthBytes) {
		throw new DbLimitError(
			`SQL script of ${byteLength} bytes exceeds DB_MAX_EXEC_LENGTH_BYTES (${limits.maxExecLengthBytes})`,
		);
	}

	const statements = splitSqlStatements(query);
	if (statements.length > limits.maxExecStatements) {
		throw new DbLimitError(
			`SQL script of ${statements.length} statements exceeds DB_MAX_EXEC_STATEMENTS (${limits.maxExecStatements})`,
		);
	}

	for (const statement of statements) {
		validateStatement(statement, undefined, limits);
	}

	return statements;
}

export function validateBatch(
	statements: Array<{ query: string; params?: unknown[] }> | undefined,
	limits: DbLimits = getDbLimits(),
): void {
	if (!statements) {
		return;
	}

	if (statements.length > limits.maxBatchStatements) {
		throw new DbLimitError(
			`Batch of ${statements.length} statements exceeds DB_MAX_BATCH_STATEMENTS (${limits.maxBatchStatements})`,
		);
	}

	for (const statement of statements) {
		validateStatement(statement.query, statement.params, limits);
	}
}
