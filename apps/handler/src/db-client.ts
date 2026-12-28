import { encodeDbParams, readDbErrorMessage } from "@meetploy/shared";

import type {
	Database,
	D1DatabaseSession,
	D1ExecResult,
	DBPreparedStatement,
	DBResult,
} from "@meetploy/types";

function getFirstValueOrThrow<T>(
	row: Record<string, unknown>,
	colName: string,
): T | null {
	if (!(colName in row)) {
		throw new Error(`D1_ERROR: no such column: ${colName}`);
	}

	return (row[colName] as T) ?? null;
}

export function createDBBinding(
	databaseId: string,
	dbServiceUrl = "http://db/",
): Database {
	// Create plain JavaScript object (not class instance) that can be serialized
	const db: Database = {
		prepare(query: string): DBPreparedStatement {
			let boundParams: unknown[] = [];

			const stmt: DBPreparedStatement = {
				__db_data: { query, params: boundParams },
				bind(...values: unknown[]) {
					boundParams = encodeDbParams(values);
					stmt.__db_data = {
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
						throw new Error(
							`DB query failed: ${await readDbErrorMessage(response)}`,
						);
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
						return getFirstValueOrThrow<T>(firstRow, colName);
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
				throw new Error(
					`DB dump failed: ${await readDbErrorMessage(response)}`,
				);
			}

			return await response.arrayBuffer();
		},

		async batch<T = unknown>(
			statements: DBPreparedStatement[],
		): Promise<DBResult<T>[]> {
			const stmts = statements.map((statement) => {
				const data = statement.__db_data;
				if (!data) {
					throw new Error(
						"DB batch failed: statement is missing bound query data",
					);
				}
				return data;
			});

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
				throw new Error(
					`DB batch failed: ${await readDbErrorMessage(response)}`,
				);
			}

			return (await response.json()) as DBResult<T>[];
		},

		async exec(query: string): Promise<D1ExecResult> {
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
				throw new Error(
					`DB exec failed: ${await readDbErrorMessage(response)}`,
				);
			}

			return (await response.json()) as D1ExecResult;
		},

		withSession(): D1DatabaseSession {
			return {
				prepare(query: string): DBPreparedStatement {
					return db.prepare(query);
				},
				async batch<T = unknown>(
					statements: DBPreparedStatement[],
				): Promise<DBResult<T>[]> {
					return await db.batch(statements);
				},
				getBookmark(): string | null {
					return null;
				},
			};
		},
	};

	return db;
}
