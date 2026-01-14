/**
 * D1 Database Types
 * These types provide a Ploy-compatible interface for D1-like database operations.
 */

/**
 * Result metadata returned from D1 database operations.
 */
export interface D1ResultMeta {
	duration: number;
	rows_read: number;
	rows_written: number;
}

/**
 * Result object returned from D1 database operations.
 */
export interface D1Result<T = unknown> {
	results: T[];
	success: boolean;
	meta: D1ResultMeta;
}

/**
 * A prepared statement that can be bound with values and executed.
 */
export interface D1PreparedStatement {
	/**
	 * Bind values to the prepared statement.
	 * @param values - Values to bind to the statement placeholders.
	 * @returns The prepared statement for chaining.
	 */
	bind: (...values: unknown[]) => D1PreparedStatement;

	/**
	 * Execute the statement and return the result with metadata.
	 * @returns A promise resolving to the result object.
	 */
	run: <T = unknown>() => Promise<D1Result<T>>;

	/**
	 * Execute the statement and return all matching rows.
	 * @returns A promise resolving to the result object with all rows.
	 */
	all: <T = unknown>() => Promise<D1Result<T>>;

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
 * D1 Database interface for SQL database operations.
 * Compatible with Cloudflare D1 and Ploy's database binding.
 */
export interface D1Database {
	/**
	 * Prepare a SQL statement for execution.
	 * @param query - The SQL query string.
	 * @returns A prepared statement.
	 */
	prepare: (query: string) => D1PreparedStatement;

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
	exec: (query: string) => Promise<D1Result>;

	/**
	 * Execute multiple statements in a batch.
	 * @param statements - Array of prepared statements to execute.
	 * @returns A promise resolving to an array of results.
	 */
	batch: <T = unknown>(
		statements: D1PreparedStatement[],
	) => Promise<D1Result<T>[]>;
}
