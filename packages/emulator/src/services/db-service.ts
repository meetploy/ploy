import {
	DbLimitError,
	getDbLimits,
	validateBatch,
	validateExec,
	validateStatement,
} from "@meetploy/shared";

import type { SqliteDatabase } from "@/utils/sqlite-db.js";
import type { Context } from "hono";

export interface DBRequest {
	bindingName?: string;
	databaseId?: string;
	method: "prepare" | "exec" | "batch" | "dump";
	query?: string;
	params?: unknown[];
	statements?: Array<{ query: string; params?: unknown[] }>;
}

export interface D1ExecResult {
	count: number;
	duration: number;
}

export interface DBResult<T = unknown> {
	results: T[];
	success: boolean;
	meta: {
		duration: number;
		rows_read: number;
		rows_written: number;
		changes?: number;
		last_row_id?: number;
		changed_db?: boolean;
		size_after?: number;
		served_by?: string;
	};
}

export function createDbHandler(
	getDatabase: (bindingName: string) => SqliteDatabase,
) {
	return async (c: Context) => {
		const startTime = Date.now();

		try {
			const body: DBRequest = await c.req.json();
			const { bindingName, databaseId, method, query, params, statements } =
				body;

			// Support both bindingName (worker runtime) and databaseId (Next.js dev)
			const dbName = bindingName ?? databaseId;
			if (!dbName) {
				return c.json({ error: "Missing bindingName or databaseId" }, 400);
			}

			// Same caps the deployed DB service enforces, so oversized statements
			// fail here during development instead of after deploying.
			const limits = getDbLimits();
			let execStatements: string[] | undefined;
			if (method === "prepare" && query) {
				validateStatement(query, params, limits);
			} else if (method === "exec" && query) {
				execStatements = validateExec(query, limits);
			} else if (method === "batch") {
				validateBatch(statements, limits);
			}

			const db = getDatabase(dbName);

			if (method === "prepare" && query) {
				const stmt = db.prepare(query);
				const isSelect = query.trim().toUpperCase().startsWith("SELECT");

				let results: unknown[];
				let changes = 0;
				let lastInsertRowid = 0;

				if (isSelect) {
					results = params?.length ? stmt.all(...params) : stmt.all();
				} else {
					const info = params?.length ? stmt.run(...params) : stmt.run();
					changes = info.changes;
					lastInsertRowid = Number(info.lastInsertRowid);
					results = [];
				}

				const duration = Date.now() - startTime;
				return c.json({
					results,
					success: true,
					meta: {
						duration,
						rows_read: results.length,
						rows_written: changes,
						changes,
						last_row_id: lastInsertRowid,
						changed_db: !isSelect && changes > 0,
						size_after: 0,
						served_by: "ploy-emulator",
					},
				} satisfies DBResult);
			}

			if (method === "exec" && query) {
				db.exec(query);
				const duration = Date.now() - startTime;
				return c.json({
					count: (execStatements ?? []).length,
					duration,
				} satisfies D1ExecResult);
			}

			if (method === "batch" && statements) {
				const results: DBResult[] = [];

				const transaction = db.transaction(() => {
					for (const stmt of statements) {
						const prepared = db.prepare(stmt.query);
						const isSelect = stmt.query
							.trim()
							.toUpperCase()
							.startsWith("SELECT");

						if (isSelect) {
							const rows = stmt.params?.length
								? prepared.all(...stmt.params)
								: prepared.all();
							results.push({
								results: rows,
								success: true,
								meta: {
									duration: 0,
									rows_read: rows.length,
									rows_written: 0,
									changes: 0,
									last_row_id: 0,
									changed_db: false,
									size_after: 0,
									served_by: "ploy-emulator",
								},
							});
						} else {
							const info = stmt.params?.length
								? prepared.run(...stmt.params)
								: prepared.run();
							results.push({
								results: [],
								success: true,
								meta: {
									duration: 0,
									rows_read: 0,
									rows_written: info.changes,
									changes: info.changes,
									last_row_id: Number(info.lastInsertRowid),
									changed_db: info.changes > 0,
									size_after: 0,
									served_by: "ploy-emulator",
								},
							});
						}
					}
				});

				transaction();
				return c.json(results);
			}

			if (method === "dump") {
				const buffer = await db.dumpToBuffer();
				return new Response(new Uint8Array(buffer), {
					headers: {
						"Content-Type": "application/octet-stream",
					},
				});
			}

			return c.json({ error: "Invalid method" }, 400);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json(
				{ error: message },
				err instanceof DbLimitError ? 400 : 500,
			);
		}
	};
}
