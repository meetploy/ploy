import type { D1Database, D1PreparedStatement, D1Result } from "@/d1-types.js";

export function createD1Binding(
	projectId: string,
	d1ServiceUrl = "http://d1/",
): D1Database {
	// Create plain JavaScript object (not class instance) that can be serialized
	const db: D1Database = {
		prepare(query: string): D1PreparedStatement {
			let boundParams: unknown[] = [];

			const stmt: D1PreparedStatement = {
				bind(...values: unknown[]) {
					boundParams = values;
					// Store data for batch operations
					(stmt as any)._data = { query, params: boundParams };
					return stmt;
				},

				async run<T = unknown>(): Promise<D1Result<T>> {
					const response = await fetch(d1ServiceUrl, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							projectId,
							method: "prepare",
							query,
							params: boundParams,
						}),
					});

					if (!response.ok) {
						const errorText = await response.text();
						throw new Error(`D1 query failed: ${errorText}`);
					}

					return await response.json();
				},

				async all<T = unknown>(): Promise<D1Result<T>> {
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
			const response = await fetch(d1ServiceUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					projectId,
					method: "dump",
				}),
			});

			if (!response.ok) {
				throw new Error(`D1 dump failed: ${response.statusText}`);
			}

			return await response.arrayBuffer();
		},

		async batch<T = unknown>(
			statements: D1PreparedStatement[],
		): Promise<D1Result<T>[]> {
			// Extract query and params from each statement
			const stmts: Array<{ query: string; params?: unknown[] }> = [];

			for (const stmt of statements) {
				// Store query and params on statement object for batch
				const stmtData = (stmt as any)._data;
				if (stmtData) {
					stmts.push(stmtData);
				}
			}

			const response = await fetch(d1ServiceUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					projectId,
					method: "batch",
					statements: stmts,
				}),
			});

			if (!response.ok) {
				throw new Error(`D1 batch failed: ${response.statusText}`);
			}

			return await response.json();
		},

		async exec(query: string): Promise<D1Result> {
			const response = await fetch(d1ServiceUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					projectId,
					method: "exec",
					query,
				}),
			});

			if (!response.ok) {
				throw new Error(`D1 exec failed: ${response.statusText}`);
			}

			return await response.json();
		},
	};

	return db;
}
