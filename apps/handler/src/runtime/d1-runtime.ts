// D1 Runtime Module - Gets bundled with user workers
// This code runs inside the worker context and has access to fetch()

interface D1Result<T = unknown> {
	results: T[];
	success: boolean;
	meta: {
		duration: number;
		rows_read: number;
		rows_written: number;
	};
}

interface D1PreparedStatement {
	bind: (...values: unknown[]) => D1PreparedStatement;
	run: <T = unknown>() => Promise<D1Result<T>>;
	all: <T = unknown>() => Promise<D1Result<T>>;
	first: <T = unknown>(colName?: string) => Promise<T | null>;
	raw: <T = unknown>(options?: { columnNames?: boolean }) => Promise<T[][]>;
}

interface D1Database {
	prepare: (query: string) => D1PreparedStatement;
	dump: () => Promise<ArrayBuffer>;
	batch: <T = unknown>(
		statements: D1PreparedStatement[],
	) => Promise<D1Result<T>[]>;
	exec: (query: string) => Promise<D1Result>;
}

export function initializeD1(
	projectId: string,
	serviceUrl: string,
): D1Database {
	return {
		prepare(query: string): D1PreparedStatement {
			let boundParams: unknown[] = [];

			return {
				bind(...values: unknown[]) {
					boundParams = values;
					return this;
				},

				async run<T = unknown>(): Promise<D1Result<T>> {
					const response = await fetch(serviceUrl, {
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
				const stmtData = (stmt as any).__d1_data;
				if (stmtData) {
					stmts.push(stmtData);
				}
			}

			const response = await fetch(serviceUrl, {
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
			const response = await fetch(serviceUrl, {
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
}
