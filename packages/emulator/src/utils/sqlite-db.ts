/**
 * Wrapper around node:sqlite's DatabaseSync that provides a
 * better-sqlite3-compatible API for the emulator.
 *
 * This lets the emulator avoid the native C++ dependency of better-sqlite3
 * since perf/stability isn't critical for local dev tooling.
 */

import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DatabaseSync,
	backup,
	type SQLInputValue,
	type SQLOutputValue,
} from "node:sqlite";

import { registerVectorFunctions } from "@meetploy/shared";

export interface RunResult {
	changes: number;
	lastInsertRowid: number | bigint;
}

export interface Statement {
	/** Whether the statement produces rows (SELECT, WITH, VALUES, RETURNING, …). */
	reader: boolean;
	run: (...params: unknown[]) => RunResult;
	get: (...params: unknown[]) => unknown;
	all: (...params: unknown[]) => unknown[];
}

export interface SqliteDatabase {
	prepare: (sql: string) => Statement;
	exec: (sql: string) => void;
	close: () => void;
	pragma: (pragma: string) => void;
	transaction: <T>(fn: () => T) => () => T;
	/** Registers a SQL function on this connection, callable from triggers. */
	function: (
		name: string,
		fn: (...args: SQLOutputValue[]) => SQLInputValue,
	) => void;
	dumpToBuffer: () => Promise<Buffer>;
}

export function openDatabase(filepath: string): SqliteDatabase {
	const db = new DatabaseSync(filepath);
	registerVectorFunctions(db);

	return {
		prepare(sql: string): Statement {
			const stmt = db.prepare(sql);
			return {
				// columns() needs Node 22.16+; node:sqlite's all() also runs
				// statements without rows, so treating them as readers is safe.
				reader:
					typeof stmt.columns === "function" ? stmt.columns().length > 0 : true,
				run(...params: unknown[]): RunResult {
					const result = stmt.run(...(params as SQLInputValue[]));
					return {
						changes: Number(result.changes),
						lastInsertRowid: result.lastInsertRowid,
					};
				},
				get(...params: unknown[]): unknown {
					return stmt.get(...(params as SQLInputValue[]));
				},
				all(...params: unknown[]): unknown[] {
					return stmt.all(...(params as SQLInputValue[]));
				},
			};
		},

		exec(sql: string): void {
			db.exec(sql);
		},

		close(): void {
			db.close();
		},

		function(name, fn): void {
			db.function(name, { varargs: true }, fn);
		},

		pragma(pragma: string): void {
			db.exec(`PRAGMA ${pragma}`);
		},

		transaction<T>(fn: () => T): () => T {
			return () => {
				db.exec("BEGIN");
				try {
					const result = fn();
					db.exec("COMMIT");
					return result;
				} catch (e) {
					db.exec("ROLLBACK");
					throw e;
				}
			};
		},

		async dumpToBuffer(): Promise<Buffer> {
			const tempPath = join(tmpdir(), `ploy-dump-${randomUUID()}.db`);
			try {
				await backup(db, tempPath);
				return readFileSync(tempPath);
			} finally {
				try {
					unlinkSync(tempPath);
				} catch {
					// ignore cleanup errors
				}
			}
		},
	};
}
