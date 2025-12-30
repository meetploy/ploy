import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { serve } from "@hono/node-server";
import Database from "better-sqlite3";
import { Decimal } from "decimal.js";
import { Hono } from "hono";

import { db, tables } from "@ploy/db";
import { logger } from "@ploy/logger";

// D1 pricing constants (inline to avoid circular deps with worker)
const D1_ROWS_READ_RATE = new Decimal("0.000000001"); // $0.001 / 1M
const D1_ROWS_WRITTEN_RATE = new Decimal("0.000001"); // $1 / 1M

function calculateD1Price(rowsRead: number, rowsWritten: number): string {
	const readCost = D1_ROWS_READ_RATE.mul(rowsRead);
	const writeCost = D1_ROWS_WRITTEN_RATE.mul(rowsWritten);
	return readCost.plus(writeCost).toString();
}

async function logD1Usage(
	organizationId: string,
	projectId: string,
	rowsRead: number,
	rowsWritten: number,
	metadata?: Record<string, unknown>,
): Promise<void> {
	try {
		const price = calculateD1Price(rowsRead, rowsWritten);
		await db.insert(tables.d1UsageLog).values({
			organizationId,
			projectId,
			rowsRead,
			rowsWritten,
			price,
			metadata,
		});
	} catch (error) {
		logger.warn("Failed to log D1 usage", {
			organizationId,
			projectId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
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

interface D1Request {
	projectId: string;
	organizationId?: string; // Optional: only present for production queries
	method: "prepare" | "exec" | "dump" | "batch";
	query?: string;
	params?: unknown[];
	statements?: Array<{ query: string; params?: unknown[] }>;
}

interface D1Result<T = unknown> {
	results: T[];
	success: boolean;
	meta: {
		duration: number;
		rows_read: number;
		rows_written: number;
	};
}

const dbCache = new Map<string, Database.Database>();

function getStorageDir(): string {
	return process.env.D1_STORAGE_DIR || "/tmp/ploy-d1-storage";
}

function getDatabasePath(projectId: string): string {
	if (!projectId || projectId.includes("..") || projectId.includes("/")) {
		throw new Error("Invalid projectId format");
	}

	const baseDir = getStorageDir();
	const projectDir = join(baseDir, "projects", projectId);

	if (!existsSync(projectDir)) {
		mkdirSync(projectDir, { recursive: true });
	}

	return join(projectDir, "default.db");
}

function getDatabase(projectId: string): Database.Database {
	if (!dbCache.has(projectId)) {
		const dbPath = getDatabasePath(projectId);
		const db = new Database(dbPath);

		db.pragma("journal_mode = WAL");
		db.pragma("synchronous = NORMAL");
		db.pragma("foreign_keys = ON");

		dbCache.set(projectId, db);
	}

	return dbCache.get(projectId)!;
}

function executeQuery(
	db: Database.Database,
	query: string,
	params?: unknown[],
): D1Result {
	const startTime = performance.now();
	const stmt = db.prepare(query);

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

	return {
		results: result,
		success: true,
		meta: {
			duration,
			rows_read: rowsRead,
			rows_written: rowsWritten,
		},
	};
}

const app = new Hono();

app.post("/", async (c) => {
	try {
		const req: D1Request = await c.req.json();
		const sqliteDb = getDatabase(req.projectId);

		switch (req.method) {
			case "prepare": {
				const result = executeQuery(sqliteDb, req.query!, req.params);

				// Log usage if organizationId is provided (production queries)
				if (req.organizationId && result.success) {
					await logD1Usage(
						req.organizationId,
						req.projectId,
						result.meta.rows_read,
						result.meta.rows_written,
						{ method: "prepare", queryType: getQueryType(req.query!) },
					);
				}

				return c.json(result);
			}

			case "exec": {
				// Use db.exec() which supports multiple statements and handles whitespace better
				const startTime = performance.now();
				sqliteDb.exec(req.query!);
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
				const results = req.statements!.map((stmt) =>
					executeQuery(sqliteDb, stmt.query, stmt.params),
				);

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

					await logD1Usage(
						req.organizationId,
						req.projectId,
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
		// eslint-disable-next-line no-console
		console.error("D1 error:", error);
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

app.get("/", (c) => c.text("D1 Service OK"));

const port = Number(process.env.PORT) || 4004;
// eslint-disable-next-line no-console
console.log(`D1 service starting on port ${port}`);

serve({
	port,
	fetch: app.fetch,
});
