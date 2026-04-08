import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import {
	createClient,
	type Client,
	type InArgs,
	type InValue,
} from "@libsql/client";
import { db } from "@meetploy/db";
import Database from "better-sqlite3";

export type DbSource = "local" | "turso";

export interface DBRequest {
	databaseId: string;
	organizationId?: string;
	method: "prepare" | "exec" | "dump" | "batch";
	query?: string;
	params?: unknown[];
	statements?: Array<{ query: string; params?: unknown[] }>;
}

export interface DBResult<T = unknown> {
	results: T[];
	success: boolean;
	meta: {
		duration: number;
		rows_read: number;
		rows_written: number;
		query_plan?: string;
		changes?: number;
		last_row_id?: number | bigint;
	};
}

interface DbBackend {
	readonly source: DbSource;
	prepare: (
		databaseId: string,
		query: string,
		params?: unknown[],
		captureQueryPlan?: boolean,
	) => Promise<DBResult>;
	exec: (databaseId: string, query: string) => Promise<DBResult>;
	batch: (
		databaseId: string,
		statements: Array<{ query: string; params?: unknown[] }>,
	) => Promise<DBResult[]>;
	dump: (databaseId: string) => Promise<ArrayBuffer>;
	invalidate: (databaseId: string) => Promise<boolean>;
}

interface TursoDatabaseConfig {
	url: string;
	authToken: string;
}

interface DatabaseConnectionRecord {
	id: string;
	provider: string;
	tursoUrl: string | null;
	tursoAuthToken: string | null;
}

const localDbCache = new Map<string, Database.Database>();
const tursoClientCache = new Map<string, Client>();

function getStorageDir(env = process.env): string {
	const dir = env.DB_STORAGE_DIR;
	if (!dir) {
		throw new Error("DB_STORAGE_DIR environment variable is required");
	}
	return dir;
}

function getDatabasePath(databaseId: string, env = process.env): string {
	if (!databaseId || databaseId.includes("..") || databaseId.includes("/")) {
		throw new Error("Invalid databaseId format");
	}

	const baseDir = getStorageDir(env);
	const databaseDir = join(baseDir, "databases", databaseId);

	if (!existsSync(databaseDir)) {
		mkdirSync(databaseDir, { recursive: true });
	}

	return join(databaseDir, "default.db");
}

function getLocalDatabase(
	databaseId: string,
	env = process.env,
): Database.Database {
	if (!localDbCache.has(databaseId)) {
		const sqliteDb = new Database(getDatabasePath(databaseId, env));
		sqliteDb.pragma("journal_mode = WAL");
		sqliteDb.pragma("synchronous = NORMAL");
		sqliteDb.pragma("foreign_keys = ON");
		localDbCache.set(databaseId, sqliteDb);
	}

	return localDbCache.get(databaseId)!;
}

export function resolveDbSource(env = process.env): DbSource {
	const configuredSource = env.DB_SOURCE?.trim().toLowerCase();
	if (!configuredSource) {
		return "local";
	}

	if (configuredSource === "local" || configuredSource === "turso") {
		return configuredSource;
	}

	throw new Error(
		`Unsupported DB_SOURCE "${configuredSource}". Expected "local" or "turso".`,
	);
}

export function resolveStoredTursoDatabaseConfig(
	database: DatabaseConnectionRecord,
): TursoDatabaseConfig {
	if (!database.tursoUrl) {
		throw new Error(
			`Database "${database.id}" is configured for Turso but is missing tursoUrl`,
		);
	}

	if (!database.tursoAuthToken) {
		throw new Error(
			`Database "${database.id}" is configured for Turso but is missing tursoAuthToken`,
		);
	}

	return {
		url: database.tursoUrl,
		authToken: database.tursoAuthToken,
	};
}

function normalizeLibsqlValue(value: unknown): unknown {
	if (value instanceof ArrayBuffer) {
		return new Uint8Array(value);
	}

	if (
		typeof value === "object" &&
		value !== null &&
		"buffer" in value &&
		value instanceof Uint8Array
	) {
		return value;
	}

	return value;
}

function normalizeTursoValue(value: unknown): InValue {
	if (
		value === null ||
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "bigint" ||
		typeof value === "boolean" ||
		value instanceof Uint8Array ||
		value instanceof Date
	) {
		return value;
	}

	if (value instanceof ArrayBuffer) {
		return new Uint8Array(value);
	}

	throw new Error(
		`Unsupported Turso parameter type: ${
			value === undefined ? "undefined" : typeof value
		}`,
	);
}

function normalizeTursoArgs(params?: unknown[]): InArgs | undefined {
	if (!params) {
		return undefined;
	}

	return params.map((param) => normalizeTursoValue(param));
}

function normalizeLibsqlRows(result: {
	rows: Array<Record<string, unknown> | ArrayLike<unknown>>;
	columns: string[];
}): Record<string, unknown>[] {
	return result.rows.map((row) => {
		if (Array.isArray(row)) {
			return Object.fromEntries(
				result.columns.map((column, index) => [
					column,
					normalizeLibsqlValue(row[index]),
				]),
			);
		}

		return Object.fromEntries(
			result.columns.map((column) => [
				column,
				normalizeLibsqlValue((row as Record<string, unknown>)[column]),
			]),
		);
	});
}

function executeLocalQuery(
	sqliteDb: Database.Database,
	query: string,
	params?: unknown[],
	captureQueryPlan = false,
): DBResult {
	const startTime = performance.now();
	const stmt = sqliteDb.prepare(query);

	let result: unknown[];
	let rowsRead = 0;
	let rowsWritten = 0;

	const trimmedQuery = query.trim().toUpperCase();
	if (
		trimmedQuery.startsWith("SELECT") ||
		trimmedQuery.startsWith("PRAGMA") ||
		trimmedQuery.startsWith("EXPLAIN")
	) {
		result = stmt.all(...(params || []));
		rowsRead = result.length;
	} else {
		const info = stmt.run(...(params || []));
		rowsWritten = info.changes;
		result = [];
	}

	const duration = performance.now() - startTime;
	let queryPlan: string | undefined;

	if (
		captureQueryPlan &&
		trimmedQuery.startsWith("SELECT") &&
		!trimmedQuery.startsWith("EXPLAIN")
	) {
		try {
			const planRows = sqliteDb
				.prepare(`EXPLAIN QUERY PLAN ${query}`)
				.all(...(params || [])) as Array<{ detail: string }>;
			queryPlan = planRows.map((row) => row.detail).join("\n");
		} catch {
			queryPlan = undefined;
		}
	}

	return {
		results: result,
		success: true,
		meta: {
			duration,
			rows_read: rowsRead,
			rows_written: rowsWritten,
			query_plan: queryPlan,
		},
	};
}

function createLocalBackend(env = process.env): DbBackend {
	return {
		source: "local",
		async prepare(databaseId, query, params, captureQueryPlan) {
			return executeLocalQuery(
				getLocalDatabase(databaseId, env),
				query,
				params,
				captureQueryPlan,
			);
		},
		async exec(databaseId, query) {
			const sqliteDb = getLocalDatabase(databaseId, env);
			const startTime = performance.now();
			sqliteDb.transaction((sql: string) => {
				sqliteDb.exec(sql);
			})(query);
			return {
				results: [],
				success: true,
				meta: {
					duration: performance.now() - startTime,
					rows_read: 0,
					rows_written: 0,
				},
			};
		},
		async batch(databaseId, statements) {
			const sqliteDb = getLocalDatabase(databaseId, env);
			return sqliteDb.transaction(
				(batchStatements: Array<{ query: string; params?: unknown[] }>) =>
					batchStatements.map((statement) =>
						executeLocalQuery(sqliteDb, statement.query, statement.params),
					),
			)(statements);
		},
		async dump(databaseId) {
			const buffer = getLocalDatabase(databaseId, env).serialize();
			return Uint8Array.from(buffer).buffer;
		},
		async invalidate(databaseId) {
			if (!localDbCache.has(databaseId)) {
				return false;
			}

			try {
				localDbCache.get(databaseId)?.close();
			} catch {
				// Ignore close errors during invalidation.
			}

			localDbCache.delete(databaseId);
			return true;
		},
	};
}

async function getDatabaseConnectionRecord(
	databaseId: string,
): Promise<DatabaseConnectionRecord> {
	const database = await db.query.database.findFirst({
		where: {
			id: { eq: databaseId },
		},
	});

	if (!database) {
		throw new Error(`Database "${databaseId}" was not found`);
	}

	return {
		id: database.id,
		provider: database.provider,
		tursoUrl: database.tursoUrl,
		tursoAuthToken: database.tursoAuthToken,
	};
}

async function getTursoClient(databaseId: string): Promise<Client> {
	if (!tursoClientCache.has(databaseId)) {
		const database = await getDatabaseConnectionRecord(databaseId);
		const { url, authToken } = resolveStoredTursoDatabaseConfig(database);
		tursoClientCache.set(
			databaseId,
			createClient({
				url,
				authToken,
			}),
		);
	}

	return tursoClientCache.get(databaseId)!;
}

async function getTursoQueryPlan(
	client: Client,
	query: string,
	params?: unknown[],
): Promise<string | undefined> {
	try {
		const planResult = await client.execute({
			sql: `EXPLAIN QUERY PLAN ${query}`,
			args: normalizeTursoArgs(params),
		});

		const planRows = normalizeLibsqlRows(planResult);
		return planRows
			.map((row) => row.detail)
			.filter((detail): detail is string => typeof detail === "string")
			.join("\n");
	} catch {
		return undefined;
	}
}

async function executeTursoQuery(
	client: Client,
	query: string,
	params?: unknown[],
	captureQueryPlan = false,
): Promise<DBResult> {
	const startTime = performance.now();
	const result = await client.execute({
		sql: query,
		args: normalizeTursoArgs(params),
	});
	const duration = performance.now() - startTime;
	const trimmedQuery = query.trim().toUpperCase();
	const normalizedRows = normalizeLibsqlRows(result);
	const queryPlan =
		captureQueryPlan &&
		trimmedQuery.startsWith("SELECT") &&
		!trimmedQuery.startsWith("EXPLAIN")
			? await getTursoQueryPlan(client, query, params)
			: undefined;

	return {
		results: normalizedRows,
		success: true,
		meta: {
			duration,
			rows_read: normalizedRows.length,
			rows_written: result.rowsAffected,
			query_plan: queryPlan,
			changes: result.rowsAffected,
			last_row_id: result.lastInsertRowid,
		},
	};
}

function createTursoBackend(env = process.env): DbBackend {
	return {
		source: "turso",
		async prepare(databaseId, query, params, captureQueryPlan) {
			return await executeTursoQuery(
				await getTursoClient(databaseId),
				query,
				params,
				captureQueryPlan,
			);
		},
		async exec(databaseId, query) {
			const client = await getTursoClient(databaseId);
			const startTime = performance.now();
			const executeMultiple = (
				client as Client & { executeMultiple?: (sql: string) => Promise<void> }
			).executeMultiple;

			if (typeof executeMultiple === "function") {
				await executeMultiple.call(client, query);
			} else {
				await client.execute(query);
			}

			return {
				results: [],
				success: true,
				meta: {
					duration: performance.now() - startTime,
					rows_read: 0,
					rows_written: 0,
				},
			};
		},
		async batch(databaseId, statements) {
			const client = await getTursoClient(databaseId);
			const startTime = performance.now();
			const results = await client.batch(
				statements.map((statement) => ({
					sql: statement.query,
					args: normalizeTursoArgs(statement.params),
				})),
				"write",
			);
			const duration = performance.now() - startTime;

			return results.map((result) => {
				const normalizedRows = normalizeLibsqlRows(result);
				return {
					results: normalizedRows,
					success: true,
					meta: {
						duration,
						rows_read: normalizedRows.length,
						rows_written: result.rowsAffected,
						changes: result.rowsAffected,
						last_row_id: result.lastInsertRowid,
					},
				};
			});
		},
		async dump(databaseId) {
			throw new Error(
				`Database dump is not supported when DB_SOURCE=turso (databaseId=${databaseId})`,
			);
		},
		async invalidate(databaseId) {
			const client = tursoClientCache.get(databaseId);
			if (!client) {
				return false;
			}

			const close = (client as { close?: () => void }).close;
			if (typeof close === "function") {
				close.call(client);
			}

			tursoClientCache.delete(databaseId);
			return true;
		},
	};
}

export function createDbBackend(env = process.env): DbBackend {
	const localBackend = createLocalBackend(env);
	const tursoBackend = createTursoBackend(env);
	const defaultSource = resolveDbSource(env);

	async function resolveRuntimeBackend(databaseId: string): Promise<DbBackend> {
		if (defaultSource === "local") {
			return localBackend;
		}

		const database = await getDatabaseConnectionRecord(databaseId);
		return database.provider === "turso" ? tursoBackend : localBackend;
	}

	return {
		source: defaultSource,
		async prepare(databaseId, query, params, captureQueryPlan) {
			return await (await resolveRuntimeBackend(databaseId)).prepare(
				databaseId,
				query,
				params,
				captureQueryPlan,
			);
		},
		async exec(databaseId, query) {
			return await (await resolveRuntimeBackend(databaseId)).exec(
				databaseId,
				query,
			);
		},
		async batch(databaseId, statements) {
			return await (await resolveRuntimeBackend(databaseId)).batch(
				databaseId,
				statements,
			);
		},
		async dump(databaseId) {
			return await (await resolveRuntimeBackend(databaseId)).dump(databaseId);
		},
		async invalidate(databaseId) {
			const localInvalidated = await localBackend.invalidate(databaseId);
			const tursoInvalidated = await tursoBackend.invalidate(databaseId);
			return localInvalidated || tursoInvalidated;
		},
	};
}
