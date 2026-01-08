// DB Runtime Module - Gets bundled with user workers
// This code runs inside the worker context and has access to fetch()

interface DBResult<T = unknown> {
	results: T[];
	success: boolean;
	meta: {
		duration: number;
		rows_read: number;
		rows_written: number;
	};
}

interface DBPreparedStatement {
	bind: (...values: unknown[]) => DBPreparedStatement;
	run: <T = unknown>() => Promise<DBResult<T>>;
	all: <T = unknown>() => Promise<DBResult<T>>;
	first: <T = unknown>(colName?: string) => Promise<T | null>;
	raw: <T = unknown>(options?: { columnNames?: boolean }) => Promise<T[][]>;
}

interface DBDatabase {
	prepare: (query: string) => DBPreparedStatement;
	dump: () => Promise<ArrayBuffer>;
	batch: <T = unknown>(
		statements: DBPreparedStatement[],
	) => Promise<DBResult<T>[]>;
	exec: (query: string) => Promise<DBResult>;
}

export function initializeDB(
	databaseId: string,
	serviceUrl: string,
): DBDatabase {
	return {
		prepare(query: string): DBPreparedStatement {
			let boundParams: unknown[] = [];

			return {
				bind(...values: unknown[]) {
					boundParams = values;
					return this;
				},

				async run<T = unknown>(): Promise<DBResult<T>> {
					const response = await fetch(serviceUrl, {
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

					return await response.json();
				},

				async all<T = unknown>(): Promise<DBResult<T>> {
					return await this.run<T>();
				},

				async first<T = unknown>(colName?: string): Promise<T | null> {
					const result = await this.run();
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
					const result = await this.run();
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
		},

		async dump(): Promise<ArrayBuffer> {
			const response = await fetch(serviceUrl, {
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
				const stmtData = (stmt as any).__db_data;
				if (stmtData) {
					stmts.push(stmtData);
				}
			}

			const response = await fetch(serviceUrl, {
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

			return await response.json();
		},

		async exec(query: string): Promise<DBResult> {
			const response = await fetch(serviceUrl, {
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

			return await response.json();
		},
	};
}
