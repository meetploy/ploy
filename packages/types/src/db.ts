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
}

/**
 * Result object returned from database operations.
 */
export interface DBResult<T = unknown> {
	results: T[];
	success: boolean;
	meta: DBResultMeta;
}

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
}

/**
 * Database interface for SQL database operations.
 * Compatible with Ploy's database binding.
 */
export interface DBDatabase {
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
	exec: (query: string) => Promise<DBResult>;

	/**
	 * Execute multiple statements in a batch.
	 * @param statements - Array of prepared statements to execute.
	 * @returns A promise resolving to an array of results.
	 */
	batch: <T = unknown>(
		statements: DBPreparedStatement[],
	) => Promise<DBResult<T>[]>;
}
