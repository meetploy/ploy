import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";

import { db, tables } from "@meetploy/db";
import { logger, requestLogMode } from "@meetploy/logger";
import {
	DB_BUDGETS_MS,
	dbRequestBudget,
	REQUEST_LOGS_HEADER,
} from "@meetploy/shared";

interface StateGetRequest {
	stateId: string;
	stateName: string;
	organizationId: string;
	key: string;
}

interface StateSetRequest {
	stateId: string;
	stateName: string;
	organizationId: string;
	key: string;
	value: string;
	metadata?: unknown;
	expiration?: number | null;
	encoding?: string;
}

interface StateDeleteRequest {
	stateId: string;
	stateName: string;
	organizationId: string;
	key: string;
}

interface UpdateDoc {
	$set?: Record<string, unknown>;
	$unset?: Record<string, unknown>;
	$inc?: Record<string, number>;
	$push?: Record<string, unknown>;
	$pop?: Record<string, 1 | -1>;
}

interface StateUpdateRequest {
	stateId: string;
	stateName: string;
	organizationId: string;
	key: string;
	update: UpdateDoc;
}

interface StateListRequest {
	stateId: string;
	stateName: string;
	organizationId: string;
	prefix?: string;
	limit?: number;
	cursor?: string;
}

type StateRequest =
	| StateGetRequest
	| StateSetRequest
	| StateDeleteRequest
	| StateUpdateRequest
	| StateListRequest;

interface StateEntryRow {
	value: string;
	metadata: string | null;
	expiration: number | null;
	encoding: string;
}

interface StateKeyRow {
	key: string;
	metadata: string | null;
	expiration: number | null;
}

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function getNowInSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

function escapeLikePattern(value: string): string {
	return value
		.replaceAll("\\", "\\\\")
		.replaceAll("%", "\\%")
		.replaceAll("_", "\\_");
}

function createErrorWithCause(message: string, cause: unknown): Error {
	if (cause instanceof Error) {
		return new Error(message, { cause });
	}
	return new Error(`${message}: ${String(cause)}`);
}

function formatRequestContext(
	context: Record<string, unknown>,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(context)
			.filter(([, value]) => value !== undefined && value !== "")
			.map(([key, value]) => [key, String(value)]),
	);
}

function stateRequestLogContext(
	req: Partial<StateRequest>,
): Record<string, string> {
	return formatRequestContext({
		stateId: req.stateId,
		stateName: req.stateName,
		organizationId: req.organizationId,
		key: "key" in req ? req.key : undefined,
	});
}

async function readResponseError(response: Response): Promise<string> {
	const errorText = await response.text();
	return errorText || response.statusText || "empty response body";
}

async function fetchStateDb(
	operation: string,
	body: Record<string, unknown>,
	context: Record<string, unknown>,
): Promise<Response> {
	let response: Response;
	// Setting the table up is idempotent and helps the next call even when it
	// outlasts this one; everything else must answer the waiting worker.
	const budget = dbRequestBudget(
		body.method === "exec" ? DB_BUDGETS_MS.console : DB_BUDGETS_MS.platform,
	);

	try {
		response = await fetch(`${DB_URL}/`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...budget.headers,
				...(requestLogMode() === "full"
					? {}
					: { [REQUEST_LOGS_HEADER]: "off" }),
			},
			body: JSON.stringify(body),
			signal: budget.signal,
		});
	} catch (error) {
		const requestContext = formatRequestContext({ dbUrl: DB_URL, ...context });
		throw createErrorWithCause(
			`${operation} failed while calling state DB (${JSON.stringify(requestContext)}): ${getErrorMessage(error)}`,
			error,
		);
	}

	if (!response.ok) {
		const errorText = await readResponseError(response);
		const requestContext = formatRequestContext({
			dbUrl: DB_URL,
			status: response.status,
			statusText: response.statusText,
			...context,
		});
		throw new Error(
			`${operation} failed: ${errorText} (${JSON.stringify(requestContext)})`,
		);
	}

	return response;
}

function logStateRouteError(
	operation: string,
	req: Partial<StateRequest>,
	error: unknown,
): Error {
	const normalizedError =
		error instanceof Error ? error : new Error(String(error));
	const cause =
		normalizedError.cause instanceof Error
			? {
					type: normalizedError.cause.name,
					message: normalizedError.cause.message,
					stack: normalizedError.cause.stack,
				}
			: normalizedError.cause;
	logger.error(`State ${operation} failed`, {
		error: normalizedError,
		cause,
		...stateRequestLogContext(req),
	});
	return normalizedError;
}

/**
 * Convert a dot-notation field path to a SQLite JSON path.
 * e.g. "name" → "$.name", "queue.0.text" → "$.queue[0].text"
 */
function fieldToJsonPath(field: string): string {
	const segments = field.split(".");
	let path = "$";
	for (const seg of segments) {
		if (/^\d+$/.test(seg)) {
			path += `[${seg}]`;
		} else {
			path += `.${seg}`;
		}
	}
	return path;
}

/**
 * Build a SQL expression that applies MongoDB-style update operators.
 * Each operator wraps the previous expression, starting from the `value` column.
 */
function buildUpdateExpression(doc: UpdateDoc): {
	sql: string;
	params: unknown[];
} {
	let expr = "value";
	const params: unknown[] = [];

	if (doc.$set) {
		for (const [field, val] of Object.entries(doc.$set)) {
			expr = `json_set(${expr}, ?, json(?))`;
			params.push(fieldToJsonPath(field), JSON.stringify(val));
		}
	}

	if (doc.$unset) {
		for (const field of Object.keys(doc.$unset)) {
			expr = `json_remove(${expr}, ?)`;
			params.push(fieldToJsonPath(field));
		}
	}

	if (doc.$inc) {
		for (const [field, amount] of Object.entries(doc.$inc)) {
			const path = fieldToJsonPath(field);
			expr = `json_set(${expr}, ?, COALESCE(json_extract(value, ?), 0) + ?)`;
			params.push(path, path, amount);
		}
	}

	if (doc.$push) {
		for (const [field, val] of Object.entries(doc.$push)) {
			expr = `json_insert(${expr}, ? || '[#]', json(?))`;
			params.push(fieldToJsonPath(field), JSON.stringify(val));
		}
	}

	if (doc.$pop) {
		for (const [field, direction] of Object.entries(doc.$pop)) {
			const path = fieldToJsonPath(field);
			if (direction === -1) {
				expr = `json_remove(${expr}, ? || '[0]')`;
				params.push(path);
			} else {
				expr = `json_remove(${expr}, ? || '[' || CAST(json_array_length(json_extract(value, ?)) - 1 AS TEXT) || ']')`;
				params.push(path, path);
			}
		}
	}

	return { sql: expr, params };
}

const KV_TABLE_INIT = `CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, metadata TEXT, expiration INTEGER, encoding TEXT NOT NULL DEFAULT 'text')`;

// Idempotent column additions so KV tables created with the original
// (key, value) schema gain metadata/expiration/encoding without data loss.
const KV_MIGRATIONS = [
	`ALTER TABLE kv ADD COLUMN metadata TEXT`,
	`ALTER TABLE kv ADD COLUMN expiration INTEGER`,
	`ALTER TABLE kv ADD COLUMN encoding TEXT NOT NULL DEFAULT 'text'`,
];

const DB_URL = process.env.DB_URL ?? "http://localhost:4004";

function isSchemaError(error: unknown): boolean {
	const msg = error instanceof Error ? error.message : String(error);
	return (
		msg.includes("no such table: kv") ||
		msg.includes("no such column") ||
		msg.includes("has no column named")
	);
}

function isDuplicateColumnError(error: unknown): boolean {
	const msg = error instanceof Error ? error.message : String(error);
	return msg.includes("duplicate column name");
}

async function ensureKVTable(stateId: string): Promise<void> {
	await fetchStateDb(
		"Initialize state KV table",
		{ databaseId: stateId, method: "exec", query: KV_TABLE_INIT },
		{ stateId, method: "exec" },
	);

	for (const migration of KV_MIGRATIONS) {
		try {
			await fetchStateDb(
				"Migrate state KV table",
				{ databaseId: stateId, method: "exec", query: migration },
				{ stateId, method: "exec" },
			);
		} catch (error) {
			if (!isDuplicateColumnError(error)) {
				throw error;
			}
		}
	}
}

/** Billed to the organization, if one is given. */
async function dbQuery(
	stateId: string,
	organizationId: string | undefined,
	query: string,
	params: unknown[],
): Promise<{
	results: unknown[];
	success: boolean;
	meta: { rows_read: number; rows_written: number };
}> {
	const response = await fetchStateDb(
		"State DB query",
		{
			databaseId: stateId,
			organizationId,
			method: "prepare",
			query,
			params,
		},
		{
			stateId,
			organizationId,
			method: "prepare",
			query,
		},
	);

	return (await response.json()) as {
		results: unknown[];
		success: boolean;
		meta: { rows_read: number; rows_written: number };
	};
}

/**
 * Run a KV query, lazily creating/migrating the table on schema errors and
 * retrying once. Handles both the missing-table and missing-column cases so
 * tables created with the original (key, value) schema are upgraded in place.
 */
async function queryKV(
	stateId: string,
	organizationId: string,
	query: string,
	params: unknown[],
): Promise<{
	results: unknown[];
	success: boolean;
	meta: { rows_read: number; rows_written: number };
}> {
	try {
		return await dbQuery(stateId, organizationId, query, params);
	} catch (error) {
		if (!isSchemaError(error)) {
			throw error;
		}
		await ensureKVTable(stateId);
		return await dbQuery(stateId, organizationId, query, params);
	}
}

/** Expired entries that one statement deletes. */
const CLEAR_BATCH = 1000;

/**
 * Has the expired entries of a state deleted from now on. Without that they
 * stay, unreadable, and keep the exact time at which they ended.
 */
async function clearExpiredFromNowOn(stateId: string): Promise<void> {
	await db
		.update(tables.state)
		.set({
			clearExpired: true,
			// Would be the time of the request.
			updatedAt: sql`${tables.state.updatedAt}`,
		})
		.where(
			and(eq(tables.state.id, stateId), eq(tables.state.clearExpired, false)),
		);
}

/** Deletes the entries of a state that no app can read anymore. */
export async function deleteExpiredEntries(stateId: string): Promise<void> {
	const now = getNowInSeconds();
	for (;;) {
		try {
			const { meta } = await dbQuery(
				stateId,
				undefined,
				`DELETE FROM kv WHERE key IN (
					SELECT key FROM kv WHERE expiration <= ? LIMIT ${CLEAR_BATCH}
				)`,
				[now],
			);
			if (!meta.rows_written) {
				return;
			}
		} catch (error) {
			if (isSchemaError(error)) {
				return;
			}
			throw error;
		}
	}
}

export const stateRoutes = new Hono();

stateRoutes.post("/get", async (c) => {
	let req: Partial<StateGetRequest> = {};

	try {
		const parsedReq = await c.req.json();
		req = parsedReq;

		const result = await queryKV(
			parsedReq.stateId,
			parsedReq.organizationId,
			"SELECT value, metadata, expiration, encoding FROM kv WHERE key = ? AND (expiration IS NULL OR expiration > ?)",
			[parsedReq.key, getNowInSeconds()],
		);
		const row = result.results[0] as StateEntryRow | undefined;

		return c.json({
			value: row?.value ?? null,
			metadata: row?.metadata ? JSON.parse(row.metadata) : null,
			expiration: row?.expiration ?? null,
			encoding: row?.encoding ?? "text",
		});
	} catch (error) {
		const normalizedError = logStateRouteError("get", req, error);
		return c.json(
			{
				success: false,
				error: normalizedError.message,
			},
			500,
		);
	}
});

stateRoutes.post("/get-with-metadata", async (c) => {
	let req: Partial<StateGetRequest> = {};

	try {
		const parsedReq = await c.req.json();
		req = parsedReq;

		const result = await queryKV(
			parsedReq.stateId,
			parsedReq.organizationId,
			"SELECT value, metadata, expiration, encoding FROM kv WHERE key = ? AND (expiration IS NULL OR expiration > ?)",
			[parsedReq.key, getNowInSeconds()],
		);
		const row = result.results[0] as StateEntryRow | undefined;

		return c.json({
			value: row?.value ?? null,
			metadata: row?.metadata ? JSON.parse(row.metadata) : null,
			expiration: row?.expiration ?? null,
			encoding: row?.encoding ?? "text",
		});
	} catch (error) {
		const normalizedError = logStateRouteError("get-with-metadata", req, error);
		return c.json(
			{
				success: false,
				error: normalizedError.message,
			},
			500,
		);
	}
});

stateRoutes.post("/set", async (c) => {
	let req: Partial<StateSetRequest> = {};

	try {
		const parsedReq = await c.req.json();
		req = parsedReq;

		if (parsedReq.expiration && requestLogMode() !== "full") {
			// Before the entry exists, so that a stop in between leaves none behind.
			await clearExpiredFromNowOn(parsedReq.stateId);
		}
		await queryKV(
			parsedReq.stateId,
			parsedReq.organizationId,
			"INSERT OR REPLACE INTO kv (key, value, metadata, expiration, encoding) VALUES (?, ?, ?, ?, ?)",
			[
				parsedReq.key,
				parsedReq.value,
				parsedReq.metadata === undefined || parsedReq.metadata === null
					? null
					: JSON.stringify(parsedReq.metadata),
				parsedReq.expiration ?? null,
				parsedReq.encoding ?? "text",
			],
		);

		return c.json({ success: true });
	} catch (error) {
		const normalizedError = logStateRouteError("set", req, error);
		return c.json(
			{
				success: false,
				error: normalizedError.message,
			},
			500,
		);
	}
});

stateRoutes.post("/delete", async (c) => {
	let req: Partial<StateDeleteRequest> = {};

	try {
		const parsedReq = await c.req.json();
		req = parsedReq;

		await queryKV(
			parsedReq.stateId,
			parsedReq.organizationId,
			"DELETE FROM kv WHERE key = ?",
			[parsedReq.key],
		);

		return c.json({ success: true });
	} catch (error) {
		const normalizedError = logStateRouteError("delete", req, error);
		return c.json(
			{
				success: false,
				error: normalizedError.message,
			},
			500,
		);
	}
});

stateRoutes.post("/update", async (c) => {
	let req: Partial<StateUpdateRequest> = {};

	try {
		const parsedReq = await c.req.json();
		req = parsedReq;

		if (!parsedReq.update || Object.keys(parsedReq.update).length === 0) {
			return c.json({ success: true });
		}

		const { sql: expr, params } = buildUpdateExpression(parsedReq.update);

		await queryKV(
			parsedReq.stateId,
			parsedReq.organizationId,
			`UPDATE kv SET value = ${expr}, encoding = 'text' WHERE key = ? AND (expiration IS NULL OR expiration > ?)`,
			[...params, parsedReq.key, getNowInSeconds()],
		);

		return c.json({ success: true });
	} catch (error) {
		const normalizedError = logStateRouteError("update", req, error);
		return c.json(
			{
				success: false,
				error: normalizedError.message,
			},
			500,
		);
	}
});

stateRoutes.post("/list", async (c) => {
	let req: Partial<StateListRequest> = {};

	try {
		const parsedReq = await c.req.json();
		req = parsedReq;

		const prefix = parsedReq.prefix ?? "";
		const limit = parsedReq.limit ?? 1000;
		const cursor = parsedReq.cursor ?? null;
		const safeLimit = Math.max(1, Math.min(limit, 1000));
		const escapedPrefix = `${escapeLikePattern(prefix)}%`;

		const result = await queryKV(
			parsedReq.stateId,
			parsedReq.organizationId,
			`SELECT key, metadata, expiration FROM kv
			 WHERE key LIKE ? ESCAPE '\\'
			   AND (? IS NULL OR key > ?)
			   AND (expiration IS NULL OR expiration > ?)
			 ORDER BY key ASC
			 LIMIT ?`,
			[escapedPrefix, cursor, cursor, getNowInSeconds(), safeLimit + 1],
		);
		const rows = result.results as StateKeyRow[];

		const hasMore = rows.length > safeLimit;
		const visibleRows = hasMore ? rows.slice(0, safeLimit) : rows;

		const response = {
			success: true,
			keys: visibleRows.map((row) => ({
				name: row.key,
				expiration: row.expiration ?? undefined,
				metadata: row.metadata ? JSON.parse(row.metadata) : undefined,
			})),
			list_complete: !hasMore,
		};

		const nextCursor = hasMore ? visibleRows.at(-1)?.key : undefined;
		return c.json(nextCursor ? { ...response, cursor: nextCursor } : response);
	} catch (error) {
		const normalizedError = logStateRouteError("list", req, error);
		return c.json(
			{
				success: false,
				error: normalizedError.message,
			},
			500,
		);
	}
});
