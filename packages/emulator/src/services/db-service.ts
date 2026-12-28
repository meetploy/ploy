import {
	DbLimitError,
	decodeDbParams,
	getDbLimits,
	normalizeDbRows,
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
		changes: number;
		last_row_id: number;
		changed_db: boolean;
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
			const { bindingName, databaseId, method, query } = body;
			const params = decodeDbParams(body.params);
			const statements = body.statements?.map((statement) => ({
				...statement,
				params: decodeDbParams(statement.params),
			}));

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
				const result = executeStatement(db, query, params);
				result.meta.duration = Date.now() - startTime;
				return c.json(result satisfies DBResult);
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
						results.push(executeStatement(db, stmt.query, stmt.params));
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
/**
 * Runs one statement and shapes the result like D1. Whether it returns rows
 * comes from SQLite, not its first keyword, so `WITH … SELECT`, `VALUES`,
 * comment-prefixed queries and `INSERT/UPDATE/DELETE … RETURNING` return rows.
 */
export function executeStatement(
	db: SqliteDatabase,
	query: string,
	params?: unknown[],
): DBResult {
	const stmt = db.prepare(query);
	const args = params ?? [];

	let results: unknown[] = [];
	let rowsRead = 0;
	let changes = 0;
	let lastRowId = 0;

	if (stmt.reader) {
		const before = totalChanges(db);
		results = normalizeDbRows(stmt.all(...args));
		if (totalChanges(db) !== before) {
			// A write with RETURNING: read what it changed once all rows are
			// stepped. Reads skip this, since changes() reports the previous write.
			const info = db
				.prepare("SELECT changes() AS changes, last_insert_rowid() AS id")
				.get() as { changes: number | bigint; id: number | bigint };
			changes = Number(info.changes);
			lastRowId = Number(info.id);
		} else {
			rowsRead = results.length;
		}
	} else {
		const info = stmt.run(...args);
		changes = info.changes;
		lastRowId = Number(info.lastInsertRowid);
	}

	return {
		results,
		success: true,
		meta: {
			duration: 0,
			rows_read: rowsRead,
			rows_written: changes,
			changes,
			last_row_id: lastRowId,
			changed_db: changes > 0,
			size_after: 0,
			served_by: "ploy-emulator",
		},
	};
}
function totalChanges(db: SqliteDatabase): number {
	const row = db.prepare("SELECT total_changes() AS n").get() as {
		n: number | bigint;
	};
	return Number(row.n);
}
