import { createHash, randomUUID } from "node:crypto";

import { serve } from "@hono/node-server";
import { Decimal } from "decimal.js";
import { Hono } from "hono";

import {
	ensureDatabasePlacement,
	getDatabasePlacementWithPrimary,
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

function isReadOnlyQuery(query: string): boolean {
	const trimmed = query.trim().toUpperCase();
	return trimmed.startsWith("SELECT") || trimmed.startsWith("EXPLAIN");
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
const LIBSQL_READ_YOUR_WRITES_MS = Number.parseInt(
	process.env.LIBSQL_READ_YOUR_WRITES_MS || "1000",
	10,
);

function shouldSampleQueryPlan(): boolean {
	return Math.random() < QUERY_PLAN_SAMPLE_RATE;
}

const placementCache = new Map<string, LibsqlPlacement>();
const primaryReadUntil = new Map<string, number>();

function markRecentWrite(databaseId: string): void {
	primaryReadUntil.set(databaseId, Date.now() + LIBSQL_READ_YOUR_WRITES_MS);
}

function shouldPreferPrimaryRead(databaseId: string): boolean {
	const until = primaryReadUntil.get(databaseId);
	if (until === undefined) {
		return false;
	}

	if (until <= Date.now()) {
		primaryReadUntil.delete(databaseId);
		return false;
	}

	return true;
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

	if (!placement.primaryReplica?.httpUrl) {
		throw new Error(
			`libSQL primary replica is not configured for database ${databaseId}. Set LIBSQL_PRIMARY_HTTP_URL and LIBSQL_PRIMARY_ADMIN_URL, or start the local libSQL services.`,
		);
	}

	const resolvedPlacement: LibsqlPlacement = {
		databaseId,
		namespace: placement.namespace,
		storageGroupId: placement.storageGroupId,
		primaryReplica: {
			httpUrl: placement.primaryReplica.httpUrl,
			adminUrl: placement.primaryReplica.adminUrl,
		},
		replicas: placement.replicas.map((replica) => ({
			httpUrl: replica.httpUrl ?? "",
			adminUrl: replica.adminUrl,
		})).filter((replica) => replica.httpUrl.length > 0),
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
			{ preference: "read" },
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
		// If EXPLAIN fails (e.g., for DDL statements), return undefined
		return undefined;
	}
}

async function executePreparedQuery(
	databaseId: string,
	placement: LibsqlPlacement,
	query: string,
	params?: unknown[],
	captureQueryPlan = false,
): Promise<DbResult> {
	const preference =
		isReadOnlyQuery(query) && !shouldPreferPrimaryRead(databaseId)
			? "read"
			: "write";
	const result = await executeStatement(placement, query, params, {
		preference,
	});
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
		const placement = await resolvePlacement(req.databaseId);

		switch (req.method) {
			case "prepare": {
				const captureQueryPlan = Boolean(
					req.organizationId && shouldSampleQueryPlan(),
				);
				const result = await executePreparedQuery(
					req.databaseId,
					placement,
					req.query!,
					req.params,
					captureQueryPlan,
				);

				if (!isReadOnlyQuery(req.query!)) {
					markRecentWrite(req.databaseId);
				}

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
					markRecentWrite(req.databaseId);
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
				markRecentWrite(req.databaseId);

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
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

app.get("/", (c) => c.text("DB Service OK"));

app.post("/invalidate/:databaseId", (c) => {
	const databaseId = c.req.param("databaseId");
	const deletedPlacement = placementCache.delete(databaseId);
	const deletedReadPreference = primaryReadUntil.delete(databaseId);

	if (deletedPlacement || deletedReadPreference) {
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
