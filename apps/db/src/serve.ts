import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { serve } from "@hono/node-server";
import Database from "better-sqlite3";
import { Decimal } from "decimal.js";
import { Hono } from "hono";

import {
	StorageMode,
	ensureDatabasePlacement,
	getStorageMode,
	getDatabasePlacementWithPrimary,
	getTursoPitrOldestTimestamp,
} from "@meetploy/db";
import { publishDbUsageLogEntry } from "@meetploy/cache";
import { logger } from "@meetploy/logger";

import {
	type DbResult,
	dumpNamespace,
	executeBatch,
	executeStatement,
	type LibsqlPlacement,
	splitSqlStatements,
} from "./libsql.js";

// DB pricing constants (inline to avoid circular deps with worker)
const DB_ROWS_READ_RATE = new Decimal("0.000000001"); // $0.001 / 1M
const DB_ROWS_WRITTEN_RATE = new Decimal("0.000001"); // $1 / 1M

// Query insights sampling rate (0.0 to 1.0, default 1.0 = 100%)
const QUERY_INSIGHTS_SAMPLE_RATE = parseFloat(
	process.env.QUERY_INSIGHTS_SAMPLE_RATE || "1.0",
);
const MAX_QUERY_TEXT_LENGTH = 2000;

// Per-statement and per-batch caps. Cloudflare D1 enforces 100 bound params,
// 100 KB of SQL text, and a small batch ceiling because every call is an RPC
// across multi-tenant infra. Ploy runs SQLite in-process so we default to far
// higher caps; operators can tighten or loosen via env vars.
const MAX_SQL_LENGTH_BYTES = parseInt(
	process.env.DB_MAX_SQL_LENGTH_BYTES || "1048576",
	10,
);
const MAX_SQL_BOUND_PARAMS = parseInt(
	process.env.DB_MAX_SQL_BOUND_PARAMS || "10000",
	10,
);
const MAX_BATCH_STATEMENTS = parseInt(
	process.env.DB_MAX_BATCH_STATEMENTS || "1000",
	10,
);

class DbLimitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DbLimitError";
	}
}

function validateStatement(query: string, params: unknown[] | undefined): void {
	const byteLength = Buffer.byteLength(query, "utf8");
	if (byteLength > MAX_SQL_LENGTH_BYTES) {
		throw new DbLimitError(
			`SQL statement of ${byteLength} bytes exceeds DB_MAX_SQL_LENGTH_BYTES (${MAX_SQL_LENGTH_BYTES})`,
		);
	}
	if (params && params.length > MAX_SQL_BOUND_PARAMS) {
		throw new DbLimitError(
			`Statement with ${params.length} bound params exceeds DB_MAX_SQL_BOUND_PARAMS (${MAX_SQL_BOUND_PARAMS})`,
		);
	}
}

function validateBatch(
	statements: Array<{ query: string; params?: unknown[] }> | undefined,
): void {
	if (!statements) return;
	if (statements.length > MAX_BATCH_STATEMENTS) {
		throw new DbLimitError(
			`Batch of ${statements.length} statements exceeds DB_MAX_BATCH_STATEMENTS (${MAX_BATCH_STATEMENTS})`,
		);
	}
	for (const statement of statements) {
		validateStatement(statement.query, statement.params);
	}
}

function calculateDBPrice(rowsRead: number, rowsWritten: number): string {
	const readCost = DB_ROWS_READ_RATE.mul(rowsRead);
	const writeCost = DB_ROWS_WRITTEN_RATE.mul(rowsWritten);
	return readCost.plus(writeCost).toString();
}

function normalizeQuery(query: string): string {
	let normalized = query
		.replace(/'[^']*'/g, "?")
		.replace(/"[^"]*"/g, "?")
		.replace(/\b\d+(\.\d+)?\b/g, "?")
		.replace(/\s+/g, " ")
		.trim();

	if (normalized.length > MAX_QUERY_TEXT_LENGTH) {
		normalized = normalized.substring(0, MAX_QUERY_TEXT_LENGTH);
	}

	return normalized;
}

function hashQuery(normalizedQuery: string): string {
	return createHash("sha256")
		.update(normalizedQuery)
		.digest("hex")
		.slice(0, 16);
}

function shouldSampleQuery(): boolean {
	return Math.random() < QUERY_INSIGHTS_SAMPLE_RATE;
}

interface QueryInsightsData {
	query: string;
	durationMs: number;
	queryPlan?: string;
}

function enqueueDBUsage(
	organizationId: string,
	databaseId: string,
	rowsRead: number,
	rowsWritten: number,
	metadata?: Record<string, unknown>,
	queryInsights?: QueryInsightsData,
): void {
	const price = calculateDBPrice(rowsRead, rowsWritten);
	const enhancedMetadata: Record<string, unknown> = { ...metadata };

	if (queryInsights && shouldSampleQuery()) {
		const normalizedQuery = normalizeQuery(queryInsights.query);
		enhancedMetadata.queryHash = hashQuery(normalizedQuery);
		enhancedMetadata.queryText = normalizedQuery;
		enhancedMetadata.durationMs = queryInsights.durationMs;
		if (queryInsights.queryPlan) {
			enhancedMetadata.queryPlan = queryInsights.queryPlan;
		}
	}

	void publishDbUsageLogEntry({
		id: randomUUID(),
		createdAt: new Date().toISOString(),
		organizationId,
		databaseId,
		rowsRead,
		rowsWritten,
		price,
		metadata: enhancedMetadata,
	}).catch((error: unknown) => {
		logger.warn("Failed to enqueue DB usage log entry", {
			organizationId,
			databaseId,
			error: error instanceof Error ? error.message : String(error),
		});
	});
}

function getQueryType(query: string): string {
	const trimmed = query.trim().toUpperCase();
	if (trimmed.startsWith("SELECT")) {
		return "SELECT";
	}
	if (trimmed.startsWith("INSERT")) {
		return "INSERT";
	}
	if (trimmed.startsWith("UPDATE")) {
		return "UPDATE";
	}
	if (trimmed.startsWith("DELETE")) {
		return "DELETE";
	}
	if (trimmed.startsWith("CREATE")) {
		return "CREATE";
	}
	if (trimmed.startsWith("DROP")) {
		return "DROP";
	}
	if (trimmed.startsWith("ALTER")) {
		return "ALTER";
	}
	if (trimmed.startsWith("PRAGMA")) {
		return "PRAGMA";
	}
	return "OTHER";
}

interface DBRequest {
	databaseId: string;
	organizationId?: string; // Optional: only present for production queries
	method: "prepare" | "exec" | "dump" | "batch";
	query?: string;
	params?: unknown[];
	statements?: Array<{ query: string; params?: unknown[] }>;
}

// Query plan sampling rate (separate from insights sampling, lower rate for plans)
const QUERY_PLAN_SAMPLE_RATE = parseFloat(
	process.env.QUERY_PLAN_SAMPLE_RATE || "0.1",
);
const STORAGE_MODE = getStorageMode();

function shouldSampleQueryPlan(): boolean {
	return Math.random() < QUERY_PLAN_SAMPLE_RATE;
}

const placementCache = new Map<string, LibsqlPlacement>();
const dbCache = new Map<string, Database.Database>();

function getStorageDir(): string {
	const dir = process.env.DB_STORAGE_DIR;
	if (!dir) {
		throw new Error("DB_STORAGE_DIR environment variable is required");
	}

	return dir;
}

function getDatabasePath(databaseId: string): string {
	if (!databaseId || databaseId.includes("..") || databaseId.includes("/")) {
		throw new Error("Invalid databaseId format");
	}

	const databaseDir = join(getStorageDir(), "databases", databaseId);
	if (!existsSync(databaseDir)) {
		mkdirSync(databaseDir, { recursive: true });
	}

	return join(databaseDir, "default.db");
}

function getDatabase(databaseId: string): Database.Database {
	const cachedDatabase = dbCache.get(databaseId);
	if (cachedDatabase) {
		return cachedDatabase;
	}

	const sqliteDb = new Database(getDatabasePath(databaseId));
	sqliteDb.pragma("journal_mode = WAL");
	sqliteDb.pragma("synchronous = NORMAL");
	sqliteDb.pragma("foreign_keys = ON");

	dbCache.set(databaseId, sqliteDb);
	return sqliteDb;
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

function executeBasicPreparedQuery(
	sqliteDb: Database.Database,
	query: string,
	params?: unknown[],
	captureQueryPlan = false,
): DbResult {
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
		result = stmt.all(...(params ?? []));
		rowsRead = result.length;
	} else {
		const info = stmt.run(...(params ?? []));
		rowsWritten = info.changes;
		result = [];
	}

	const response: DbResult = {
		results: result,
		success: true,
		meta: {
			duration: performance.now() - startTime,
			rows_read: rowsRead,
			rows_written: rowsWritten,
		},
	};

	if (
		captureQueryPlan &&
		trimmedQuery.startsWith("SELECT") &&
		!trimmedQuery.startsWith("EXPLAIN")
	) {
		response.meta.query_plan = getBasicQueryPlan(sqliteDb, query, params);
	}

	return response;
}

async function resolvePlacement(databaseId: string): Promise<LibsqlPlacement> {
	const cachedPlacement = placementCache.get(databaseId);
	if (cachedPlacement) {
		return cachedPlacement;
	}

	await ensureDatabasePlacement({ databaseId });
	const placement = await getDatabasePlacementWithPrimary(databaseId);

	if (!placement) {
		throw new Error(`No libSQL placement found for database ${databaseId}`);
	}

	if (!placement.url) {
		throw new Error(
			`Turso is not configured for database ${databaseId}. Set DB_STORAGE_MODE=turso-cloud together with TURSO_ORGANIZATION, TURSO_API_TOKEN, and TURSO_GROUP_AUTH_TOKEN.`,
		);
	}

	const resolvedPlacement: LibsqlPlacement = {
		databaseId,
		namespace: placement.namespace,
		storageGroupId: placement.storageGroupId,
		url: placement.url,
		authToken: placement.authToken ?? undefined,
	};

	placementCache.set(databaseId, resolvedPlacement);
	return resolvedPlacement;
}

async function getQueryPlan(
	placement: LibsqlPlacement,
	query: string,
	params?: unknown[],
): Promise<string | undefined> {
	try {
		const result = await executeStatement(
			placement,
			`EXPLAIN QUERY PLAN ${query}`,
			params,
		);
		return result.results
			.map((row) =>
				typeof row === "object" &&
				row !== null &&
				"detail" in row &&
				typeof row.detail === "string"
					? row.detail
					: null,
			)
			.filter((detail): detail is string => detail !== null)
			.join("\n");
	} catch {
		return undefined;
	}
}

async function executePreparedQuery(
	placement: LibsqlPlacement,
	query: string,
	params?: unknown[],
	captureQueryPlan = false,
): Promise<DbResult> {
	const result = await executeStatement(placement, query, params);
	const trimmedQuery = query.trim().toUpperCase();

	if (
		captureQueryPlan &&
		trimmedQuery.startsWith("SELECT") &&
		!trimmedQuery.startsWith("EXPLAIN")
	) {
		result.meta.query_plan = await getQueryPlan(placement, query, params);
	}

	return result;
}

const app = new Hono();

app.post("/", async (c) => {
	try {
		const req: DBRequest = await c.req.json();
		const captureQueryPlan = Boolean(
			req.organizationId && shouldSampleQueryPlan(),
		);

		if (req.method === "prepare" || req.method === "exec") {
			if (typeof req.query === "string") {
				validateStatement(req.query, req.params);
			}
		} else if (req.method === "batch") {
			validateBatch(req.statements);
		}

		if (STORAGE_MODE === StorageMode.BASIC) {
			const sqliteDb = getDatabase(req.databaseId);

			switch (req.method) {
				case "prepare": {
					const result = executeBasicPreparedQuery(
						sqliteDb,
						req.query!,
						req.params,
						captureQueryPlan,
					);

					if (req.organizationId && result.success) {
						enqueueDBUsage(
							req.organizationId,
							req.databaseId,
							result.meta.rows_read,
							result.meta.rows_written,
							{ method: "prepare", queryType: getQueryType(req.query!) },
							{
								query: req.query!,
								durationMs: result.meta.duration,
								queryPlan: result.meta.query_plan,
							},
						);
					}

					return c.json(result);
				}

				case "exec": {
					const startTime = performance.now();
					sqliteDb.transaction((query: string) => {
						sqliteDb.exec(query);
					})(req.query ?? "");

					return c.json({
						results: [],
						success: true,
						meta: {
							duration: performance.now() - startTime,
							rows_read: 0,
							rows_written: 0,
						},
					});
				}

				case "batch": {
					const results = sqliteDb.transaction(
						(statements: Array<{ query: string; params?: unknown[] }>) =>
							statements.map((statement) =>
								executeBasicPreparedQuery(
									sqliteDb,
									statement.query,
									statement.params,
								),
							),
					)(req.statements ?? []);

					if (req.organizationId) {
						let totalRowsRead = 0;
						let totalRowsWritten = 0;

						for (const result of results) {
							totalRowsRead += result.meta.rows_read;
							totalRowsWritten += result.meta.rows_written;
						}

						enqueueDBUsage(
							req.organizationId,
							req.databaseId,
							totalRowsRead,
							totalRowsWritten,
							{ method: "batch", statementCount: req.statements?.length ?? 0 },
						);
					}

					return c.json(results);
				}

				case "dump": {
					const buffer = sqliteDb.serialize();
					return c.body(new Uint8Array(buffer), {
						headers: { "Content-Type": "application/octet-stream" },
					});
				}

				default:
					return c.text("Unknown method", 400);
			}
		}

		const placement = await resolvePlacement(req.databaseId);

		switch (req.method) {
			case "prepare": {
				const result = await executePreparedQuery(
					placement,
					req.query!,
					req.params,
					captureQueryPlan,
				);

				if (req.organizationId && result.success) {
					enqueueDBUsage(
						req.organizationId,
						req.databaseId,
						result.meta.rows_read,
						result.meta.rows_written,
						{ method: "prepare", queryType: getQueryType(req.query!) },
						{
							query: req.query!,
							durationMs: result.meta.duration,
							queryPlan: result.meta.query_plan,
						},
					);
				}

				return c.json(result);
			}

			case "exec": {
				const statements = splitSqlStatements(req.query ?? "");
				const startTime = performance.now();

				if (statements.length > 0) {
					await executeBatch(
						placement,
						statements.map((query) => ({ query, params: [] })),
					);
				}

				const duration = performance.now() - startTime;

				return c.json({
					results: [],
					success: true,
					meta: {
						duration,
						rows_read: 0,
						rows_written: 0,
					},
				});
			}

			case "batch": {
				const results = await executeBatch(placement, req.statements ?? []);

				if (req.organizationId) {
					let totalRowsRead = 0;
					let totalRowsWritten = 0;

					for (const result of results) {
						if (result.success) {
							totalRowsRead += result.meta.rows_read;
							totalRowsWritten += result.meta.rows_written;
						}
					}

					enqueueDBUsage(
						req.organizationId,
						req.databaseId,
						totalRowsRead,
						totalRowsWritten,
						{ method: "batch", statementCount: req.statements?.length ?? 0 },
					);
				}

				return c.json(results);
			}

			case "dump": {
				const buffer = await dumpNamespace(placement);
				return new Response(Buffer.from(buffer), {
					headers: { "Content-Type": "application/octet-stream" },
				});
			}

			default:
				return c.text("Unknown method", 400);
		}
	} catch (error) {
		if (error instanceof Error) {
			// eslint-disable-next-line no-console
			console.log("[__worker__] DB error", error.message);
		} else {
			// eslint-disable-next-line no-console
			console.error("DB error:", error);
		}
		return c.json(
			{
				results: [],
				success: false,
				meta: { duration: 0, rows_read: 0, rows_written: 0 },
				error: error instanceof Error ? error.message : String(error),
			},
			error instanceof DbLimitError ? 400 : 500,
		);
	}
});

app.get("/", (c) => c.text("DB Service OK"));

app.get("/backup/oldest-restore-point", async (c) => {
	if (STORAGE_MODE !== StorageMode.TURSO_CLOUD) {
		return c.json({ oldestRestorePoint: null });
	}

	try {
		const timestamp = await getTursoPitrOldestTimestamp();
		return c.json({
			oldestRestorePoint: timestamp?.toISOString() ?? null,
		});
	} catch (error) {
		logger.warn("Failed to determine Turso PITR retention window", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json({ oldestRestorePoint: null });
	}
});

app.post("/invalidate/:databaseId", (c) => {
	const databaseId = c.req.param("databaseId");
	let invalidated = false;

	if (dbCache.has(databaseId)) {
		const cachedDb = dbCache.get(databaseId);
		try {
			cachedDb?.close();
		} catch {
			// Ignore close errors
		}
		dbCache.delete(databaseId);
		invalidated = true;
	}

	const deletedPlacement = placementCache.delete(databaseId);

	if (invalidated || deletedPlacement) {
		logger.info("Invalidated database cache", { databaseId });
		return c.json({ success: true, message: "Cache invalidated" });
	}

	return c.json({ success: true, message: "No cache entry found" });
});

const port = Number(process.env.PORT) || 4004;
// eslint-disable-next-line no-console
console.log(`DB service starting on port ${port}`);

serve({
	port,
	fetch: app.fetch,
});
