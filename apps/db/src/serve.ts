import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { serve } from "@hono/node-server";
import Database from "better-sqlite3";
import { Decimal } from "decimal.js";
import { Hono } from "hono";

import { publishDbUsageLogEntry } from "@meetploy/cache";
import { logger } from "@meetploy/logger";

// DB pricing constants (inline to avoid circular deps with worker)
const DB_ROWS_READ_RATE = new Decimal("0.000000001"); // $0.001 / 1M
const DB_ROWS_WRITTEN_RATE = new Decimal("0.000001"); // $1 / 1M

// Query insights sampling rate (0.0 to 1.0, default 1.0 = 100%)
const QUERY_INSIGHTS_SAMPLE_RATE = parseFloat(
	process.env.QUERY_INSIGHTS_SAMPLE_RATE || "1.0",
);
const MAX_QUERY_TEXT_LENGTH = 2000;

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

interface DBResult<T = unknown> {
	results: T[];
	success: boolean;
	meta: {
		duration: number;
		rows_read: number;
		rows_written: number;
		query_plan?: string;
	};
}

// Query plan sampling rate (separate from insights sampling, lower rate for plans)
const QUERY_PLAN_SAMPLE_RATE = parseFloat(
	process.env.QUERY_PLAN_SAMPLE_RATE || "0.1",
);

function shouldSampleQueryPlan(): boolean {
	return Math.random() < QUERY_PLAN_SAMPLE_RATE;
}

function getQueryPlan(
	sqliteDb: Database.Database,
	query: string,
	params?: unknown[],
): string | undefined {
	try {
		const explainQuery = `EXPLAIN QUERY PLAN ${query}`;
		const stmt = sqliteDb.prepare(explainQuery);
		const planRows = stmt.all(...(params || [])) as Array<{
			id: number;
			parent: number;
			notused: number;
			detail: string;
		}>;
		return planRows.map((row) => row.detail).join("\n");
	} catch {
		// If EXPLAIN fails (e.g., for DDL statements), return undefined
		return undefined;
	}
}

const dbCache = new Map<string, Database.Database>();

function stripSqlCommentsAndStrings(sql: string): string {
	let result = "";
	let index = 0;

	while (index < sql.length) {
		const char = sql[index];
		const next = sql[index + 1];

		if (char === "'" || char === '"' || char === "`") {
			const quote = char;
			result += " ";
			index += 1;

			while (index < sql.length) {
				const current = sql[index];
				const following = sql[index + 1];

				if (current === quote) {
					if (following === quote && quote !== "`") {
						index += 2;
						continue;
					}

					index += 1;
					break;
				}

				index += 1;
			}

			continue;
		}

		if (char === "-" && next === "-") {
			result += "  ";
			index += 2;

			while (index < sql.length && sql[index] !== "\n") {
				index += 1;
			}

			continue;
		}

		if (char === "/" && next === "*") {
			result += "  ";
			index += 2;

			while (index < sql.length) {
				if (sql[index] === "*" && sql[index + 1] === "/") {
					index += 2;
					break;
				}

				index += 1;
			}

			continue;
		}

		result += char;
		index += 1;
	}

	return result;
}

function hasExplicitTransactionControl(sql: string): boolean {
	const strippedSql = stripSqlCommentsAndStrings(sql);
	return /(^|;)\s*(BEGIN(?:\s+(?:DEFERRED|IMMEDIATE|EXCLUSIVE))?(?:\s+TRANSACTION)?|COMMIT(?:\s+TRANSACTION)?|ROLLBACK(?:\s+TRANSACTION)?|SAVEPOINT\b|RELEASE(?:\s+SAVEPOINT)?\b)/im.test(
		strippedSql,
	);
}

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

	const baseDir = getStorageDir();
	const databaseDir = join(baseDir, "databases", databaseId);

	if (!existsSync(databaseDir)) {
		mkdirSync(databaseDir, { recursive: true });
	}

	return join(databaseDir, "default.db");
}

function getDatabase(databaseId: string): Database.Database {
	if (!dbCache.has(databaseId)) {
		const dbPath = getDatabasePath(databaseId);
		const sqliteDb = new Database(dbPath);

		sqliteDb.pragma("journal_mode = WAL");
		sqliteDb.pragma("synchronous = NORMAL");
		sqliteDb.pragma("foreign_keys = ON");

		dbCache.set(databaseId, sqliteDb);
	}

	return dbCache.get(databaseId)!;
}

export function clearDatabaseCache(): void {
	for (const cachedDb of dbCache.values()) {
		try {
			cachedDb.close();
		} catch {
			// Ignore close errors while clearing cache
		}
	}

	dbCache.clear();
}

function executeQuery(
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

	// Capture query plan if requested (for SELECT queries only, skip PRAGMA and EXPLAIN)
	let queryPlan: string | undefined;
	if (
		captureQueryPlan &&
		trimmedQuery.startsWith("SELECT") &&
		!trimmedQuery.startsWith("EXPLAIN")
	) {
		queryPlan = getQueryPlan(sqliteDb, query, params);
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

export const app = new Hono();

app.post("/", async (c) => {
	try {
		const req: DBRequest = await c.req.json();
		const sqliteDb = getDatabase(req.databaseId);

		switch (req.method) {
			case "prepare": {
				// Decide whether to capture query plan for this request
				const captureQueryPlan = Boolean(
					req.organizationId && shouldSampleQueryPlan(),
				);
				const result = executeQuery(
					sqliteDb,
					req.query!,
					req.params,
					captureQueryPlan,
				);

				// Log usage if organizationId is provided (production queries)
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
				if (hasExplicitTransactionControl(req.query!)) {
					sqliteDb.exec(req.query!);
				} else {
					// Keep multi-statement exec atomic unless the caller manages the transaction.
					const executeInTransaction = sqliteDb.transaction((query: string) => {
						sqliteDb.exec(query);
					});
					executeInTransaction(req.query!);
				}
				const duration = performance.now() - startTime;

				// Note: exec doesn't return accurate row counts
				// We don't bill for exec calls as they're typically DDL operations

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
				// Execute batch statements in a transaction for atomicity
				// This matches Cloudflare D1's batch semantics where all statements
				// succeed or all are rolled back
				const executeBatch = sqliteDb.transaction(
					(statements: Array<{ query: string; params?: unknown[] }>) => {
						return statements.map((stmt) =>
							executeQuery(sqliteDb, stmt.query, stmt.params),
						);
					},
				);

				const results = executeBatch(req.statements!);

				// Log aggregated usage for batch if organizationId is provided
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
						{ method: "batch", statementCount: req.statements!.length },
					);
				}

				return c.json(results);
			}

			case "dump": {
				// dump is not billed
				const buffer = sqliteDb.serialize();
				return c.body(new Uint8Array(buffer), {
					headers: { "Content-Type": "application/octet-stream" },
				});
			}

			default:
				return c.text("Unknown method", 400);
		}
	} catch (error) {
		if (error instanceof Database.SqliteError) {
			// User-caused SQLite errors (bad queries, missing tables, etc.) — not a system issue
			// eslint-disable-next-line no-console
			console.log("[__worker__] DB error", error.message);
		} else {
			// eslint-disable-next-line no-console
			console.error("DB error:", error);
		}
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

app.get("/", (c) => c.text("DB Service OK"));

// Endpoint to invalidate cached database connection (used after restore)
app.post("/invalidate/:databaseId", (c) => {
	const databaseId = c.req.param("databaseId");

	if (dbCache.has(databaseId)) {
		const cachedDb = dbCache.get(databaseId);
		try {
			cachedDb?.close();
		} catch {
			// Ignore close errors
		}
		dbCache.delete(databaseId);
		logger.info("Invalidated database cache", { databaseId });
		return c.json({ success: true, message: "Cache invalidated" });
	}

	return c.json({ success: true, message: "No cache entry found" });
});

const port = Number(process.env.PORT) || 4004;
if (process.env.NODE_ENV !== "test") {
	// eslint-disable-next-line no-console
	console.log(`DB service starting on port ${port}`);

	serve({
		port,
		fetch: app.fetch,
	});
}
