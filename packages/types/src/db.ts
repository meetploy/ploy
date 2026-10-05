/**
 * Database Types
 * These types provide a Ploy-compatible interface for database operations.
 */

/**
 * Result metadata returned from database operations.
 */
export interface DBResultMeta {
	duration: number;
	rows_read: number;
	rows_written: number;
	/**
	 * Rows affected by the statement. Always present, and always equal to
	 * `rows_written` on Ploy. Prefer it over `rows_written` for portability:
	 * on Cloudflare D1 `rows_written` is a billing metric that also counts
	 * index writes, so it can exceed the affected-row count.
	 */
	changes: number;
	last_row_id: number | bigint;
	changed_db: boolean;
	size_after?: number;
	served_by?: string;
}

/**
 * Result object returned from database operations.
 */
export interface DBResult<T = unknown> {
	results: T[];
	success: true;
	meta: DBResultMeta;
	error?: never;
}

export interface D1ExecResult {
	count: number;
	duration: number;
}

export type D1SessionConstraint = "first-primary" | "first-unconstrained";
export type D1SessionBookmark = string;

/**
 * A prepared statement that can be bound with values and executed.
 */
export interface DBPreparedStatement {
	/**
	 * Bind values to the prepared statement.
	 * @param values - Values to bind to the statement placeholders.
	 * @returns The prepared statement for chaining.
	 */
	bind: (...values: unknown[]) => DBPreparedStatement;

	/**
	 * Execute the statement and return the result with metadata.
	 * @returns A promise resolving to the result object.
	 */
	run: <T = unknown>() => Promise<DBResult<T>>;

	/**
	 * Execute the statement and return all matching rows.
	 * @returns A promise resolving to the result object with all rows.
	 */
	all: <T = unknown>() => Promise<DBResult<T>>;

	/**
	 * Execute the statement and return the first matching row.
	 * @param colName - Optional column name to extract from the first row.
	 * @returns A promise resolving to the first row or a specific column value.
	 */
	first: <T = unknown>(colName?: string) => Promise<T | null>;

	/**
	 * Execute the statement and return raw results as arrays.
	 * @param options - Optional settings for raw output.
	 * @param options.columnNames - If true, include column names as the first row.
	 * @returns A promise resolving to an array of row arrays.
	 */
	raw: <T = unknown>(options?: { columnNames?: boolean }) => Promise<T[][]>;

	/**
	 * Internal statement payload used by the runtime to send batched statements.
	 * Mirrors the prepared statement shape used by Cloudflare D1 wrappers.
	 * @internal
	 */
	__db_data?: {
		query: string;
		params: unknown[];
	};
}

/**
 * Database interface for SQL database operations.
 * Compatible with Ploy's database binding.
 */
export interface Database {
	/**
	 * Prepare a SQL statement for execution.
	 * @param query - The SQL query string.
	 * @returns A prepared statement.
	 */
	prepare: (query: string) => DBPreparedStatement;

	/**
	 * Dump the entire database as a binary blob.
	 * @returns A promise resolving to the database contents as an ArrayBuffer.
	 */
	dump: () => Promise<ArrayBuffer>;

	/**
	 * Execute raw SQL directly.
	 * @param query - The SQL query string to execute.
	 * @returns A promise resolving to the result.
	 */
	exec: (query: string) => Promise<D1ExecResult>;

	/**
	 * Execute multiple statements in a batch.
	 * @param statements - Array of prepared statements to execute.
	 * @returns A promise resolving to an array of results.
	 */
	batch: <T = unknown>(
		statements: DBPreparedStatement[],
	) => Promise<DBResult<T>[]>;

	/**
	 * Create a D1 session-compatible view of this database.
	 * Ploy currently treats sessions as a no-op and returns the same binding.
	 */
	withSession: (
		constraintOrBookmark?: D1SessionBookmark | D1SessionConstraint,
	) => D1DatabaseSession;
}

export interface D1DatabaseSession {
	prepare: (query: string) => DBPreparedStatement;
	batch: <T = unknown>(
		statements: DBPreparedStatement[],
	) => Promise<DBResult<T>[]>;
	getBookmark: () => D1SessionBookmark | null;
}

/**
 * Cloudflare-compatible D1 type aliases.
 */
export type D1Database = Database;
export type D1PreparedStatement = DBPreparedStatement;
export type D1Result<T = unknown> = DBResult<T>;
