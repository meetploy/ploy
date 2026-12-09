import { normalizeDbRows } from "@meetploy/shared";

import { assertReadOnlyStatement } from "./read-only.js";

import type { DbResult } from "./libsql.js";
import type Database from "better-sqlite3";

interface ChangeCounters {
	total: number;
	changes: number;
	id: number | bigint;
}

function readChangeCounters(sqliteDb: Database.Database): ChangeCounters {
	return sqliteDb
		.prepare(
			"SELECT total_changes() AS total, changes() AS changes, last_insert_rowid() AS id",
		)
		.get() as ChangeCounters;
}

function getBasicQueryPlan(
	sqliteDb: Database.Database,
	query: string,
	params?: unknown[],
): string | undefined {
	try {
		const stmt = sqliteDb.prepare(`EXPLAIN QUERY PLAN ${query}`);
		const rows = stmt.all(...(params ?? [])) as Array<{ detail: string }>;
		return rows.map((row) => row.detail).join("\n");
	} catch {
		return undefined;
	}
}

/**
 * Runs one statement on a local SQLite database and shapes the result like
 * D1. Whether the statement returns rows comes from SQLite (`stmt.reader`),
 * not from its first keyword, so `WITH … SELECT`, `VALUES`, statements behind
 * a leading comment and `INSERT/UPDATE/DELETE … RETURNING` return their rows.
 */
export function executeBasicPreparedQuery(
	sqliteDb: Database.Database,
	query: string,
	params?: unknown[],
	captureQueryPlan = false,
): DbResult {
	const startTime = performance.now();
	const stmt = sqliteDb.prepare(query);
	assertReadOnlyStatement(sqliteDb, stmt);

	let result: unknown[];
	let rowsRead = 0;
	let rowsWritten = 0;
	let lastRowId = 0;

	if (stmt.reader) {
		// Statements SQLite cannot prove read-only but that change no rows
		// (`PRAGMA journal_mode`, `EXPLAIN INSERT …`) leave changes() at the
		// previous write's count. Like better-sqlite3's run(), trust changes()
		// only when total_changes() moved.
		const before = stmt.readonly ? undefined : readChangeCounters(sqliteDb);
		result = stmt.all(...(params ?? []));
		// better-sqlite3 exposes no scan counters, so basic storage meters the
		// rows returned. Turso storage meters rows scanned (see libsql.ts).
		rowsRead = result.length;
		if (before) {
			const after = readChangeCounters(sqliteDb);
			if (after.total !== before.total) {
				rowsWritten = after.changes;
				lastRowId = Number(after.id);
			}
		}
	} else {
		const info = stmt.run(...(params ?? []));
		rowsWritten = info.changes;
		lastRowId = Number(info.lastInsertRowid);
		result = [];
	}

	const response: DbResult = {
		results: normalizeDbRows(result),
		success: true,
		meta: {
			duration: performance.now() - startTime,
			rows_read: rowsRead,
			rows_written: rowsWritten,
			changes: rowsWritten,
			last_row_id: lastRowId,
			changed_db: rowsWritten > 0,
		},
	};

	const trimmedQuery = query.trim().toUpperCase();
	if (
		captureQueryPlan &&
		trimmedQuery.startsWith("SELECT") &&
		!trimmedQuery.startsWith("EXPLAIN")
	) {
		response.meta.query_plan = getBasicQueryPlan(sqliteDb, query, params);
	}

	return response;
}
