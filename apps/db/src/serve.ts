import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { serve } from "@hono/node-server";
import Database from "better-sqlite3";
import { Hono } from "hono";

interface D1Request {
	projectId: string;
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
		const db = getDatabase(req.projectId);

		switch (req.method) {
			case "prepare": {
				const result = executeQuery(db, req.query!, req.params);
				return c.json(result);
			}

			case "exec": {
				// Use db.exec() which supports multiple statements and handles whitespace better
				const startTime = performance.now();
				db.exec(req.query!);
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
				const results = req.statements!.map((stmt) =>
					executeQuery(db, stmt.query, stmt.params),
				);
				return c.json(results);
			}

			case "dump": {
				const buffer = db.serialize();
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
