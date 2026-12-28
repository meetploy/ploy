import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serve } from "@hono/node-server";
import Database from "better-sqlite3";
import { Hono } from "hono";

import { publishDbUsageLogEntry } from "@meetploy/cache";
import {
	StorageMode,
	deleteTursoDatabaseStorage,
	ensureDatabasePlacement,
	getStorageMode,
	getDatabasePlacementWithPrimary,
	getTursoPitrOldestTimestamp,
	getTursoReadOnlyGroupAuthToken,
} from "@meetploy/db";
import {
	createDiagnosticMiddleware,
	createPlatformMetricsMiddleware,
	observeDbStatements,
	startPlatformMetrics,
	stopPlatformMetrics,
} from "@meetploy/instrumentation";
import { logger, requestLogMode } from "@meetploy/logger";
import {
	DB_BUDGET_HEADER,
	DB_BUDGETS_MS,
	DB_NOT_SENT_HEADER,
	DbLimitError,
	decodeDbParams,
	dbUsagePrice,
	dependencyFailureAttribution,
	requestId,
	REQUEST_ID_HEADER,
	getDbLimits,
	parseDbBudget,
	splitSqlStatements,
	validateBatch,
	validateExec,
	validateStatement,
	isLocalDevelopment,
	registerVectorFunctions,
} from "@meetploy/shared";

import { executeBasicPreparedQuery } from "./basic-query.js";
import { isDeletableDatabaseId } from "./database-id.js";
import {
	type DbDeadline,
	type DbResult,
	dumpNamespace,
	executeBatch,
	executeStatement,
	type LibsqlPlacement,
	executeMigration,
	extractErrorCode,
	isNotSentError,
	startDbDeadline,
	type StatementUsage,
	statementLimit,
} from "./libsql.js";
import { executeBasicMigration } from "./migration.js";
import {
	READ_ONLY_METHODS,
	READ_ONLY_VIOLATION_MESSAGE,
	isReadOnlyViolation,
	openReadOnlyDatabase,
} from "./read-only.js";
import { applyRuntimeDatabaseScope } from "./runtime-scope.js";
import { DatabaseBusyError } from "./statement-limit.js";

import type { Context } from "hono";

function resolveDbLimits() {
	return getDbLimits(process.env, (invalid) => {
		logger.warn("Invalid DB limit configuration, using fallback", {
			...invalid,
		});
	});
}

// Query insights sampling rate (0.0 to 1.0, default 1.0 = 100%)
const QUERY_INSIGHTS_SAMPLE_RATE = parseFloat(
	process.env.QUERY_INSIGHTS_SAMPLE_RATE || "1.0",
);
const MAX_QUERY_TEXT_LENGTH = 2000;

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
	const price = dbUsagePrice(rowsRead, rowsWritten);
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

function enqueueBatchUsage(
	organizationId: string,
	databaseId: string,
	results: DbResult[],
	metadata: Record<string, unknown>,
): void {
	let rowsRead = 0;
	let rowsWritten = 0;
	for (const result of results) {
		if (result.success) {
			rowsRead += result.meta.rows_read;
			rowsWritten += result.meta.rows_written;
		}
	}
	enqueueDBUsage(organizationId, databaseId, rowsRead, rowsWritten, metadata);
}

/** Records what a batch that ended in an error read and wrote until then. */
function enqueueFailedUsage(
	req: DBRequest,
	usage: StatementUsage[],
	metadata: Record<string, unknown>,
): void {
	if (!req.organizationId || usage.length === 0) {
		return;
	}
	let rowsRead = 0;
	let rowsWritten = 0;
	for (const entry of usage) {
		rowsRead += entry.rowsRead;
		rowsWritten += entry.rowsWritten;
	}
	enqueueDBUsage(
		req.organizationId,
		req.databaseId,
		rowsRead,
		rowsWritten,
		metadata,
	);
}

/**
 * Builds a detailed error message by walking the `cause` chain.
 *
 * Node's fetch throws a generic `TypeError: fetch failed` whose real reason
 * (ECONNREFUSED, ENOTFOUND, timeouts, TLS failures, etc.) lives in `cause`.
 * Without unwrapping it we only ever surface "fetch failed", which is useless
 * for diagnosing whether the DB service can't reach libSQL/Turso.
 */
function formatErrorChain(error: unknown): string {
	if (!(error instanceof Error)) {
		return String(error);
	}

	const parts: string[] = [];
	const seen = new Set<Error>();
	let current: unknown = error;

	while (current instanceof Error && !seen.has(current)) {
		seen.add(current);
		const code = (current as { code?: unknown }).code;
		parts.push(
			typeof code === "string"
				? `${current.message} (${code})`
				: current.message,
		);
		current = (current as { cause?: unknown }).cause;
	}

	if (typeof current === "string" && current.length > 0) {
		parts.push(current);
	}

	return parts.join(": ");
}

// Extracts the host:port being reached so operators can tell at a glance which
// Turso endpoint is unreachable without parsing the free-text error message.
function extractHost(url: string | undefined): string | undefined {
	if (!url) {
		return undefined;
	}

	try {
		return new URL(url.replace(/^libsql:/, "https:")).host;
	} catch {
		return undefined;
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

interface DBRequest {
	databaseId: string;
	organizationId?: string; // Optional: only present for production queries
	method: "prepare" | "multi" | "exec" | "migrate" | "dump" | "batch";
	query?: string;
	params?: unknown[];
	statements?: Array<{ query: string; params?: unknown[] }>;
	// Run on a connection the database itself keeps read-only: a local SQLite
	// file opened read-only, or a read-only libSQL token. Set by the API for
	// members who may not change the database.
	readOnly?: boolean;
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
	const dir =
		process.env.DB_STORAGE_DIR ||
		(isLocalDevelopment() ? join(tmpdir(), "ploy-db-storage") : undefined);
	if (!dir) {
		throw new Error("DB_STORAGE_DIR environment variable is required");
	}

	return dir;
}

function getDatabaseDir(databaseId: string): string {
	if (!databaseId || databaseId.includes("..") || databaseId.includes("/")) {
		throw new Error("Invalid databaseId format");
	}

	return join(getStorageDir(), "databases", databaseId);
}

function getDatabasePath(databaseId: string): string {
	const databaseDir = getDatabaseDir(databaseId);
	if (!existsSync(databaseDir)) {
		mkdirSync(databaseDir, { recursive: true });
	}

	return join(databaseDir, "default.db");
}

/**
 * Connections are cached per database, so anything attached to one would stay
 * reachable from every later request. Statements that attach are rejected up
 * front; this drops any that slipped through before the connection is reused.
 */
function detachForeignDatabases(sqliteDb: Database.Database): void {
	const databases = sqliteDb.pragma("database_list") as Array<{
		name: string;
	}>;
	for (const { name } of databases) {
		if (name !== "main" && name !== "temp") {
			sqliteDb.prepare("DETACH DATABASE ?").run(name);
		}
	}
}

function getDatabase(databaseId: string): Database.Database {
	const cachedDatabase = dbCache.get(databaseId);
	if (cachedDatabase) {
		detachForeignDatabases(cachedDatabase);
		return cachedDatabase;
	}

	const sqliteDb = new Database(getDatabasePath(databaseId));
	registerVectorFunctions(sqliteDb);
	sqliteDb.pragma("journal_mode = WAL");
	sqliteDb.pragma("synchronous = NORMAL");
	sqliteDb.pragma("foreign_keys = ON");

	dbCache.set(databaseId, sqliteDb);
	return sqliteDb;
}

// D1 reports the affected-row count under `changes` as well as `rows_written`,
// and also returns `last_row_id`/`changed_db`. Keep all of them populated,
// including on the empty results returned for `exec` and for failures, so a
// worker sees the same result shape on Ploy as it does on D1.
function emptyMeta(duration = 0): DbResult["meta"] {
	return {
		duration,
		rows_read: 0,
		rows_written: 0,
		changes: 0,
		last_row_id: 0,
		changed_db: false,
	};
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

/** A sampled plan is for insights only; it may not hold up the query's answer. */
const QUERY_PLAN_BUDGET_MS = 1_000;

async function getQueryPlan(
	placement: LibsqlPlacement,
	query: string,
	params: unknown[],
	deadline: DbDeadline,
): Promise<string | undefined> {
	const planDeadline = startDbDeadline(QUERY_PLAN_BUDGET_MS);
	try {
		const result = await executeStatement(
			placement,
			`EXPLAIN QUERY PLAN ${query}`,
			params,
			{
				...planDeadline,
				optional: true,
				answerBy: Math.min(planDeadline.answerBy, deadline.answerBy),
			},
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
	params: unknown[] = [],
	captureQueryPlan: boolean,
	deadline: DbDeadline,
): Promise<DbResult> {
	const result = await executeStatement(placement, query, params, deadline);
	const trimmedQuery = query.trim().toUpperCase();

	if (
		captureQueryPlan &&
		trimmedQuery.startsWith("SELECT") &&
		!trimmedQuery.startsWith("EXPLAIN")
	) {
		result.meta.query_plan = await getQueryPlan(
			placement,
			query,
			params,
			deadline,
		);
	}

	return result;
}

const app = new Hono();

app.use("*", createPlatformMetricsMiddleware());
app.use("*", createDiagnosticMiddleware("db"));

async function handleDbRequest(
	c: Context,
	runtimeScope?: { organizationId: string; databaseId: string },
) {
	let req: DBRequest | undefined;
	let placement: LibsqlPlacement | undefined;
	let readOnlyDb: Database.Database | undefined;
	const requestStart = performance.now();
	const correlationId = requestId(c.req.header(REQUEST_ID_HEADER));
	c.header(REQUEST_ID_HEADER, correlationId);
	const deadline = startDbDeadline(
		parseDbBudget(
			c.req.header(DB_BUDGET_HEADER),
			// Runtime requests come from a worker. A platform caller that names no
			// budget predates the header and may be running a migration.
			runtimeScope ? DB_BUDGETS_MS.worker : DB_BUDGETS_MS.longRunning,
		),
		{
			startedAt: requestStart,
			requestId: correlationId,
			callerSignal: c.req.raw.signal,
		},
	);
	try {
		req = await c.req.json<DBRequest>();
		if (runtimeScope) {
			req = applyRuntimeDatabaseScope(req, runtimeScope);
			if (req.method === "migrate") {
				return c.text("Unknown method", 400);
			}
		}
		req = {
			...req,
			params: decodeDbParams(req.params),
			statements: req.statements?.map((statement) => ({
				...statement,
				params: decodeDbParams(statement.params),
			})),
		};
		const captureQueryPlan = Boolean(
			req.organizationId && shouldSampleQueryPlan(),
		);

		const limits = resolveDbLimits();
		// `exec` and `multi` both carry a script of many statements, so they share
		// the roomier script caps while each statement inside still gets checked.
		let execStatements: string[] | undefined;
		if (req.method === "prepare") {
			if (typeof req.query === "string") {
				validateStatement(req.query, req.params, limits);
			}
		} else if (
			req.method === "exec" ||
			req.method === "multi" ||
			req.method === "migrate"
		) {
			execStatements = validateExec(req.query ?? "", limits);
		} else if (req.method === "batch") {
			validateBatch(req.statements, limits);
		}

		const readOnly = req.readOnly === true;
		if (readOnly && !READ_ONLY_METHODS.has(req.method)) {
			return c.json(
				{
					results: [],
					success: false,
					meta: emptyMeta(),
					error: `Method '${req.method}' is not available to read-only requests`,
				},
				400,
			);
		}

		if (STORAGE_MODE === StorageMode.BASIC) {
			// getDatabase creates the file on first use, so the read-only
			// connection always has one to open. It is closed when the request
			// ends (see `finally`).
			const writableDb = getDatabase(req.databaseId);
			readOnlyDb = readOnly ? openReadOnlyDatabase(writableDb.name) : undefined;
			const sqliteDb = readOnlyDb ?? writableDb;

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

				case "multi": {
					const statements =
						execStatements ?? splitSqlStatements(req.query ?? "");
					const results: Array<DbResult & { error?: string }> = [];

					for (const statement of statements) {
						try {
							const result = executeBasicPreparedQuery(
								sqliteDb,
								statement,
								[],
								captureQueryPlan,
							);

							if (req.organizationId && result.success) {
								enqueueDBUsage(
									req.organizationId,
									req.databaseId,
									result.meta.rows_read,
									result.meta.rows_written,
									{ method: "prepare", queryType: getQueryType(statement) },
									{
										query: statement,
										durationMs: result.meta.duration,
										queryPlan: result.meta.query_plan,
									},
								);
							}

							results.push(result);
						} catch (error) {
							// A refused write fails the whole read-only request.
							if (readOnly && isReadOnlyViolation(error)) {
								throw error;
							}
							results.push({
								results: [],
								success: false,
								meta: emptyMeta(),
								error: formatErrorChain(error),
							});
							break;
						}
					}

					return c.json(results);
				}

				case "migrate": {
					executeBasicMigration(sqliteDb, execStatements!);
					return c.json({ results: [], success: true, meta: emptyMeta() });
				}

				case "exec": {
					const startTime = performance.now();
					sqliteDb.transaction((query: string) => {
						sqliteDb.exec(query);
					})(req.query ?? "");

					return c.json({
						results: [],
						success: true,
						meta: emptyMeta(performance.now() - startTime),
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
						enqueueBatchUsage(req.organizationId, req.databaseId, results, {
							method: "batch",
							statementCount: req.statements?.length ?? 0,
						});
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

		placement = await resolvePlacement(req.databaseId);
		if (readOnly) {
			// Turso enforces the token's access level on every statement; there
			// is no fallback to the full-access token if minting one fails.
			placement = {
				...placement,
				authToken: await getTursoReadOnlyGroupAuthToken(),
			};
		}

		switch (req.method) {
			case "prepare": {
				const result = await executePreparedQuery(
					placement,
					req.query!,
					req.params,
					captureQueryPlan,
					deadline,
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

			case "multi": {
				const statements =
					execStatements ?? splitSqlStatements(req.query ?? "");
				const results: Array<DbResult & { error?: string }> = [];

				for (const statement of statements) {
					try {
						const result = await executePreparedQuery(
							placement,
							statement,
							[],
							captureQueryPlan,
							deadline,
						);

						if (req.organizationId && result.success) {
							enqueueDBUsage(
								req.organizationId,
								req.databaseId,
								result.meta.rows_read,
								result.meta.rows_written,
								{ method: "prepare", queryType: getQueryType(statement) },
								{
									query: statement,
									durationMs: result.meta.duration,
									queryPlan: result.meta.query_plan,
								},
							);
						}

						results.push(result);
					} catch (error) {
						// A refused write fails the whole read-only request.
						if (readOnly && isReadOnlyViolation(error)) {
							throw error;
						}
						results.push({
							results: [],
							success: false,
							meta: emptyMeta(),
							error: formatErrorChain(error),
						});
						break;
					}
				}

				return c.json(results);
			}

			case "migrate": {
				await executeMigration(placement, execStatements!, deadline);
				return c.json({ results: [], success: true, meta: emptyMeta() });
			}

			case "exec": {
				const statements =
					execStatements ?? splitSqlStatements(req.query ?? "");
				const startTime = performance.now();

				if (statements.length > 0) {
					const request = req;
					const metadata = {
						method: "exec",
						statementCount: statements.length,
					};
					const results = await executeBatch(
						placement,
						statements.map((query) => ({ query, params: [] })),
						deadline,
						(usage) => enqueueFailedUsage(request, usage, metadata),
					);

					if (req.organizationId) {
						enqueueBatchUsage(
							req.organizationId,
							req.databaseId,
							results,
							metadata,
						);
					}
				}

				const duration = performance.now() - startTime;

				return c.json({
					results: [],
					success: true,
					meta: emptyMeta(duration),
				});
			}

			case "batch": {
				const request = req;
				const metadata = {
					method: "batch",
					statementCount: req.statements?.length ?? 0,
				};
				const results = await executeBatch(
					placement,
					req.statements ?? [],
					deadline,
					(usage) => enqueueFailedUsage(request, usage, metadata),
				);

				if (req.organizationId) {
					enqueueBatchUsage(
						req.organizationId,
						req.databaseId,
						results,
						metadata,
					);
				}

				return c.json(results);
			}

			case "dump": {
				const buffer = await dumpNamespace(placement, deadline);
				return new Response(Buffer.from(buffer), {
					headers: { "Content-Type": "application/octet-stream" },
				});
			}

			default:
				return c.text("Unknown method", 400);
		}
	} catch (error) {
		if (req?.readOnly === true && isReadOnlyViolation(error)) {
			logger.info("Read-only DB request refused a write", {
				request_id: correlationId,
				databaseId: req.databaseId,
				method: req.method,
				storageMode: STORAGE_MODE,
				error: formatErrorChain(error),
			});
			c.header("X-Ploy-Error-Code", "read_only");
			return c.json(
				{
					results: [],
					success: false,
					meta: emptyMeta(),
					error: READ_ONLY_VIOLATION_MESSAGE,
					errorCode: "read_only",
				},
				403,
			);
		}

		const message = formatErrorChain(error);
		const durationMs = Math.round(performance.now() - requestStart);
		const errorCode = extractErrorCode(error);
		const isUserError = error instanceof DbLimitError;
		const isBusy = error instanceof DatabaseBusyError;
		const diagnosticCode = isUserError
			? "resource_limit"
			: ["SQLITE_ERROR", "SQLITE_CONSTRAINT"].includes(errorCode ?? "")
				? "invalid_input"
				: isBusy ||
					  [
							"UND_ERR_HEADERS_TIMEOUT",
							"UND_ERR_CONNECT_TIMEOUT",
							"ETIMEDOUT",
					  ].includes(errorCode ?? "")
					? "timeout"
					: "internal";
		c.header("X-Ploy-Error-Code", diagnosticCode);
		if (isNotSentError(error)) {
			c.header(DB_NOT_SENT_HEADER, "true");
		}
		const failure = {
			results: [],
			success: false,
			meta: emptyMeta(),
			error: message,
			errorCode: diagnosticCode,
		};
		if (isBusy) {
			// Refusals come in bursts: the limit logs when they start and end.
			return c.json(failure, 500);
		}

		// User-facing line surfaced in the worker's dashboard logs (the
		// [__worker__] prefix routes it there and is stripped before display).
		if (requestLogMode() === "full") {
			// eslint-disable-next-line no-console
			console.log("[__worker__] DB error", message);
		}

		// Server-side log with full context for operators diagnosing the DB
		// service itself (e.g. it cannot reach libSQL/Turso). `errorCode`,
		// `host`, and `durationMs` make connection failures filterable without
		// parsing the free-text message — a timeout shows the unreachable host
		// and a `durationMs` close to the client's connect timeout.
		//
		// A limit breach is the worker author's mistake, not a fault in this
		// service: it belongs in their logs, so record it at warn and without a
		// stack instead of paging operators with a server error.
		const logContext = {
			request_id: correlationId,
			traceId: c.req.header("X-Trace-Id"),
			...dependencyFailureAttribution(errorCode, isUserError),
			databaseId: req?.databaseId,
			organizationId: req?.organizationId,
			method: req?.method,
			queryType: req?.query ? getQueryType(req.query) : undefined,
			statementCount: req?.statements?.length,
			storageMode: STORAGE_MODE,
			host: extractHost(placement?.url),
			namespace: placement?.namespace,
			durationMs,
			errorCode,
			error: message,
		};

		if (isUserError) {
			logger.warn("DB request rejected by limits", logContext);
		} else {
			logger.error("DB request failed", {
				...logContext,
				stack: error instanceof Error ? error.stack : undefined,
			});
		}

		return c.json(failure, isUserError ? 400 : 500);
	} finally {
		readOnlyDb?.close();
	}
}

app.post("/", (c) => handleDbRequest(c));

app.post("/runtime/:organizationId/:databaseId", async (c) => {
	return await handleDbRequest(c, {
		organizationId: c.req.param("organizationId"),
		databaseId: c.req.param("databaseId"),
	});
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

// Drops a database's backing storage for good. Only platform services reach
// this route: the handler's scoped DB binding allows runtime paths only.
app.delete("/databases/:databaseId", async (c) => {
	const databaseId = c.req.param("databaseId");
	// Strict: "." would otherwise resolve to the whole databases directory.
	if (!isDeletableDatabaseId(databaseId)) {
		return c.json({ success: false, error: "Invalid databaseId format" }, 400);
	}

	const cachedDb = dbCache.get(databaseId);
	if (cachedDb) {
		try {
			cachedDb.close();
		} catch {
			// Ignore close errors
		}
		dbCache.delete(databaseId);
	}
	placementCache.delete(databaseId);

	try {
		let namespace: string | null = null;
		if (STORAGE_MODE === StorageMode.BASIC) {
			rmSync(getDatabaseDir(databaseId), { recursive: true, force: true });
		} else {
			namespace = await deleteTursoDatabaseStorage(databaseId);
		}
		logger.info("Deleted database storage", {
			databaseId,
			storageMode: STORAGE_MODE,
			namespace,
		});
		return c.json({ success: true });
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logger.error("Failed to delete database storage", {
			databaseId,
			storageMode: STORAGE_MODE,
			error: message,
		});
		return c.json({ success: false, error: message }, 500);
	}
});

const port = Number(process.env.PORT) || 4004;
const hostname = process.env.HOST ?? "127.0.0.1";
// eslint-disable-next-line no-console
console.log(`DB service starting on ${hostname}:${String(port)}`);

observeDbStatements(() => statementLimit.counts());

const server = serve({ hostname, port, fetch: app.fetch }, () => {
	void startPlatformMetrics();
});

let shuttingDown = false;

async function gracefulShutdown(signal: string) {
	if (shuttingDown) {
		return;
	}
	shuttingDown = true;
	logger.info(`${signal} received, draining DB requests`);

	await Promise.all([
		new Promise<void>((resolve) => {
			server.close(() => resolve());
		}),
		stopPlatformMetrics(),
	]);

	logger.info("DB graceful shutdown complete");
	process.exit(0);
}

process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => void gracefulShutdown("SIGINT"));
