import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import Database from "better-sqlite3";

import type { D1Result } from "@/d1-types.js";

interface D1Request {
	projectId: string;
	method: "prepare" | "exec" | "dump" | "batch";
	query?: string;
	params?: unknown[];
	statements?: Array<{ query: string; params?: unknown[] }>;
}

interface Env {
	D1_STORAGE_DIR?: string;
}

// Cache of open database connections
const dbCache = new Map<string, Database.Database>();

function getStorageDir(env: Env): string {
	return env.D1_STORAGE_DIR || "/tmp/ploy-d1-storage";
}

function getDatabasePath(projectId: string, env: Env): string {
	// Validate projectId to prevent path traversal attacks
	if (!projectId || projectId.includes("..") || projectId.includes("/")) {
		throw new Error("Invalid projectId format");
	}

	const baseDir = getStorageDir(env);
	const projectDir = join(baseDir, "projects", projectId);

	// Ensure directory exists
	if (!existsSync(projectDir)) {
		mkdirSync(projectDir, { recursive: true });
	}

	return join(projectDir, "default.db");
}

function getDatabase(projectId: string, env: Env): Database.Database {
	const cacheKey = projectId;

	if (!dbCache.has(cacheKey)) {
		const dbPath = getDatabasePath(projectId, env);
		const db = new Database(dbPath);

		// Configure SQLite for optimal performance and safety
		db.pragma("journal_mode = WAL");
		db.pragma("synchronous = NORMAL");
		db.pragma("foreign_keys = ON");

		dbCache.set(cacheKey, db);
	}

	return dbCache.get(cacheKey)!;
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

	// Determine if this is a SELECT query or a mutation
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

// noinspection JSUnusedGlobalSymbols
export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		try {
			const req: D1Request = await request.json();
			const db = getDatabase(req.projectId, env);

			switch (req.method) {
				case "prepare": {
					// For prepare, we execute immediately with bound parameters
					const result = executeQuery(db, req.query!, req.params);
					return new Response(JSON.stringify(result), {
						headers: { "Content-Type": "application/json" },
					});
				}

				case "exec": {
					const result = executeQuery(db, req.query!);
					return new Response(JSON.stringify(result), {
						headers: { "Content-Type": "application/json" },
					});
				}

				case "batch": {
					const results = req.statements!.map((stmt) =>
						executeQuery(db, stmt.query, stmt.params),
					);
					return new Response(JSON.stringify(results), {
						headers: { "Content-Type": "application/json" },
					});
				}

				case "dump": {
					const buffer = db.serialize();
					return new Response(new Uint8Array(buffer), {
						headers: { "Content-Type": "application/octet-stream" },
					});
				}

				default:
					return new Response("Unknown method", { status: 400 });
			}
		} catch (error) {
			// eslint-disable-next-line no-console
			console.error("D1 error:", error);
			return new Response(
				JSON.stringify({
					success: false,
					error: error instanceof Error ? error.message : String(error),
				}),
				{
					status: 500,
					headers: { "Content-Type": "application/json" },
				},
			);
		}
	},
};
