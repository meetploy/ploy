import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import {
	createClient,
	type Client,
	type InArgs,
	type InValue,
} from "@libsql/client";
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

function parseJsonMapEnv(
	name: string,
	rawValue: string | undefined,
): Record<string, string> {
	if (!rawValue?.trim()) {
		return {};
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawValue);
	} catch (error) {
		throw new Error(
			`${name} must be valid JSON mapping database IDs to strings: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}

	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`${name} must be a JSON object mapping database IDs to strings`);
	}

	const entries = Object.entries(parsed);
	for (const [key, value] of entries) {
		if (typeof value !== "string" || value.length === 0) {
			throw new Error(`${name}.${key} must be a non-empty string`);
		}
	}

	return parsed as Record<string, string>;
}

function resolveTemplateValue(
	template: string | undefined,
	databaseId: string,
): string | undefined {
	if (!template?.trim()) {
		return undefined;
	}

	if (!template.includes("{databaseId}")) {
		throw new Error(
			'TURSO_DATABASE_URL_TEMPLATE must include the "{databaseId}" placeholder',
		);
	}

	return template.replaceAll("{databaseId}", databaseId);
}

export function resolveTursoDatabaseConfig(
	databaseId: string,
	env = process.env,
): TursoDatabaseConfig {
	const urls = parseJsonMapEnv("TURSO_DATABASE_URLS", env.TURSO_DATABASE_URLS);
	const authTokens = parseJsonMapEnv(
		"TURSO_AUTH_TOKENS",
		env.TURSO_AUTH_TOKENS,
	);

	const url =
		urls[databaseId] ??
		resolveTemplateValue(env.TURSO_DATABASE_URL_TEMPLATE, databaseId) ??
		env.TURSO_DATABASE_URL?.trim();

	if (!url) {
		throw new Error(
			`Missing Turso URL for database "${databaseId}". Configure TURSO_DATABASE_URLS, TURSO_DATABASE_URL_TEMPLATE, or TURSO_DATABASE_URL.`,
		);
	}

	const authToken =
		authTokens[databaseId] ?? env.TURSO_AUTH_TOKEN?.trim() ?? "";

	if (!authToken) {
		throw new Error(
			`Missing Turso auth token for database "${databaseId}". Configure TURSO_AUTH_TOKENS or TURSO_AUTH_TOKEN.`,
		);
	}

	return { url, authToken };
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

function getTursoClient(
	databaseId: string,
	env = process.env,
): Client {
	if (!tursoClientCache.has(databaseId)) {
		const { url, authToken } = resolveTursoDatabaseConfig(databaseId, env);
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
				getTursoClient(databaseId, env),
				query,
				params,
				captureQueryPlan,
			);
		},
		async exec(databaseId, query) {
			const client = getTursoClient(databaseId, env);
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
			const client = getTursoClient(databaseId, env);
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
	return resolveDbSource(env) === "turso"
		? createTursoBackend(env)
		: createLocalBackend(env);
}
