import { createHash, randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { Decimal } from "decimal.js";
import { Hono } from "hono";

import { publishDbUsageLogEntry } from "@meetploy/cache";
import { logger } from "@meetploy/logger";

import { createDbBackend, type DBRequest, type DBResult } from "./backend.js";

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

// Query plan sampling rate (separate from insights sampling, lower rate for plans)
const QUERY_PLAN_SAMPLE_RATE = parseFloat(
	process.env.QUERY_PLAN_SAMPLE_RATE || "0.1",
);

function shouldSampleQueryPlan(): boolean {
	return Math.random() < QUERY_PLAN_SAMPLE_RATE;
}

const dbBackend = createDbBackend();

const app = new Hono();

app.post("/", async (c) => {
	try {
		const req: DBRequest = await c.req.json();

		switch (req.method) {
			case "prepare": {
				// Decide whether to capture query plan for this request
				const captureQueryPlan = Boolean(
					req.organizationId && shouldSampleQueryPlan(),
				);
				const result = await dbBackend.prepare(
					req.databaseId,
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
				return c.json(await dbBackend.exec(req.databaseId, req.query!));
			}

			case "batch": {
				const results = await dbBackend.batch(req.databaseId, req.statements!);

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
				return c.newResponse(await dbBackend.dump(req.databaseId), 200, {
					"Content-Type": "application/octet-stream",
				});
			}

			default:
				return c.text("Unknown method", 400);
		}
	} catch (error) {
		if (
			typeof error === "object" &&
			error !== null &&
			"name" in error &&
			error.name === "SqliteError"
		) {
			// User-caused SQLite errors (bad queries, missing tables, etc.) — not a system issue
			// eslint-disable-next-line no-console
			console.log(
				"[__worker__] DB error",
				error instanceof Error ? error.message : String(error),
			);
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

app.post("/invalidate/:databaseId", async (c) => {
	const databaseId = c.req.param("databaseId");
	const invalidated = await dbBackend.invalidate(databaseId);
	logger.info("Invalidated database cache", {
		databaseId,
		source: dbBackend.source,
		invalidated,
	});
	return c.json({
		success: true,
		message: invalidated ? "Cache invalidated" : "No cache entry found",
	});
});

const port = Number(process.env.PORT) || 4004;
// eslint-disable-next-line no-console
console.log(`DB service starting on port ${port}`);

serve({
	port,
	fetch: app.fetch,
});
