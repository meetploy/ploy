import type {
	DBDatabase,
	DBPreparedStatement,
	DBResult,
} from "@meetploy/types";

export function createDBBinding(
	databaseId: string,
	dbServiceUrl = "http://db/",
): DBDatabase {
	// Create plain JavaScript object (not class instance) that can be serialized
	const db: DBDatabase = {
		prepare(query: string): DBPreparedStatement {
			let boundParams: unknown[] = [];

			const stmt: DBPreparedStatement = {
				bind(...values: unknown[]) {
					boundParams = values;
					// Store data for batch operations
					(stmt as unknown as Record<string, unknown>)._data = {
						query,
						params: boundParams,
					};
					return stmt;
				},

				async run<T = unknown>(): Promise<DBResult<T>> {
					const response = await fetch(dbServiceUrl, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							databaseId,
							method: "prepare",
							query,
							params: boundParams,
						}),
					});

					if (!response.ok) {
						const errorText = await response.text();
						throw new Error(`DB query failed: ${errorText}`);
					}

					return (await response.json()) as DBResult<T>;
				},

				async all<T = unknown>(): Promise<DBResult<T>> {
					return await stmt.run<T>();
				},

				async first<T = unknown>(colName?: string): Promise<T | null> {
					const result = await stmt.run();
					if (result.results.length === 0) {
						return null;
					}

					const firstRow = result.results[0] as Record<string, unknown>;
					if (colName) {
						return (firstRow[colName] as T) ?? null;
					}
					return firstRow as T;
				},

				async raw<T = unknown>(options?: {
					columnNames?: boolean;
				}): Promise<T[][]> {
					const result = await stmt.run();
					const rows = result.results as Record<string, unknown>[];

					if (rows.length === 0) {
						return [];
					}

					const keys = Object.keys(rows[0]);
					const arrayRows = rows.map((row) =>
						keys.map((key) => row[key]),
					) as T[][];

					if (options?.columnNames) {
						return [keys as unknown as T[], ...arrayRows];
					}

					return arrayRows;
				},
			};

			return stmt;
		},

		async dump(): Promise<ArrayBuffer> {
			const response = await fetch(dbServiceUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId,
					method: "dump",
				}),
			});

			if (!response.ok) {
				throw new Error(`DB dump failed: ${response.statusText}`);
			}

			return await response.arrayBuffer();
		},

		async batch<T = unknown>(
			statements: DBPreparedStatement[],
		): Promise<DBResult<T>[]> {
			// Extract query and params from each statement
			const stmts: Array<{ query: string; params?: unknown[] }> = [];

			for (const stmt of statements) {
				// Store query and params on statement object for batch
				const stmtData = (stmt as unknown as Record<string, unknown>)._data as
					| { query: string; params?: unknown[] }
					| undefined;
				if (stmtData) {
					stmts.push(stmtData);
				}
			}

			const response = await fetch(dbServiceUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId,
					method: "batch",
					statements: stmts,
				}),
			});

			if (!response.ok) {
				throw new Error(`DB batch failed: ${response.statusText}`);
			}

			return (await response.json()) as DBResult<T>[];
		},

		async exec(query: string): Promise<DBResult> {
			const response = await fetch(dbServiceUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId,
					method: "exec",
					query,
				}),
			});

			if (!response.ok) {
				throw new Error(`DB exec failed: ${response.statusText}`);
			}

			return (await response.json()) as DBResult;
		},
	};

	return db;
}
