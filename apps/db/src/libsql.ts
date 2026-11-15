import {
	type Client,
	type InValue,
	type ResultSet,
	createClient,
} from "@libsql/client";

import { logger } from "@meetploy/logger";
import { normalizeDbRows } from "@meetploy/shared";

import { guardedMigrationStatements } from "./migration.js";

interface DbMeta {
	duration: number;
	rows_read: number;
	rows_written: number;
	// D1 reports the affected-row count under `changes` as well as
	// `rows_written`, so clients written against D1 read either one. Keep both
	// populated here so a worker behaves the same on Ploy and on D1.
	changes: number;
	last_row_id: number;
	changed_db: boolean;
	query_plan?: string;
}

export interface DbResult<T = unknown> {
	results: T[];
	success: boolean;
	meta: DbMeta;
}

export interface LibsqlPlacement {
	databaseId: string;
	namespace?: string;
	storageGroupId: string;
	url: string;
	authToken?: string;
}

// Without a deadline a stalled libSQL request waits for undici's 300s headers
// timeout, holding the worker's DB call open for five minutes.
export const READ_TIMEOUT_MS = 30_000;
export const WRITE_TIMEOUT_MS = 120_000;
const MAX_ATTEMPTS = 2;
const RETRY_BASE_DELAY_MS = 250;

// Failures before the request reached the server: retrying cannot apply a
// statement twice.
const CONNECT_ERROR_CODES = new Set([
	"UND_ERR_CONNECT_TIMEOUT",
	"ECONNREFUSED",
	"ENOTFOUND",
	"EAI_AGAIN",
]);
// Failures after the request may have reached the server: only safe to retry
// for statements that cannot write.
const READ_RETRY_ERROR_CODES = new Set([
	"ECONNRESET",
	"EPIPE",
	"UND_ERR_SOCKET",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
	"ETIMEDOUT",
]);
const READ_RETRY_HTTP_STATUSES = new Set([502, 503, 504]);

const READ_ONLY_STATEMENT =
	/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*(?:SELECT|EXPLAIN)\b/i;

export class LibsqlTimeoutError extends Error {
	public readonly code = "ETIMEDOUT";

	public constructor(timeoutMs: number, cause?: unknown) {
		super(`libSQL request timed out after ${timeoutMs}ms`, { cause });
		this.name = "LibsqlTimeoutError";
	}
}

const clientCache = new Map<string, Client>();

export function createTimeoutFetch(
	timeoutMs: number,
	baseFetch: typeof fetch = fetch,
): typeof fetch {
	return async (input, init) => {
		const timeout = AbortSignal.timeout(timeoutMs);
		const signals = [timeout];
		if (input instanceof Request) {
			signals.push(input.signal);
		}
		if (init?.signal) {
			signals.push(init.signal);
		}

		try {
			return await baseFetch(input, {
				...init,
				signal: AbortSignal.any(signals),
			});
		} catch (error) {
			if (timeout.aborted) {
				throw new LibsqlTimeoutError(timeoutMs, error);
			}
			throw error;
		}
	};
}

function getClient(placement: LibsqlPlacement, timeoutMs?: number): Client {
	const key = `${timeoutMs ?? "none"}|${placement.url}|${placement.authToken ?? ""}`;
	let client = clientCache.get(key);
	if (!client) {
		client = createClient({
			url: placement.url,
			authToken: placement.authToken,
			...(timeoutMs === undefined
				? {}
				: { fetch: createTimeoutFetch(timeoutMs) }),
		});
		clientCache.set(key, client);
	}
	return client;
}

function errorChain(error: unknown): Error[] {
	const chain: Error[] = [];
	let current = error;
	while (current instanceof Error && !chain.includes(current)) {
		chain.push(current);
		current = current.cause;
	}
	return chain;
}

function errorCodes(error: unknown): string[] {
	return errorChain(error)
		.map((entry) => (entry as { code?: unknown }).code)
		.filter((code): code is string => typeof code === "string");
}

// Network failures from undici bury the useful, filterable code
// (UND_ERR_CONNECT_TIMEOUT, ECONNREFUSED, ENOTFOUND, ...) several `cause`
// levels deep. Surface the most specific one.
export function extractErrorCode(error: unknown): string | undefined {
	return errorCodes(error).at(-1);
}

function extractHttpStatus(error: unknown): number | undefined {
	for (const entry of errorChain(error)) {
		const status = (entry as { status?: unknown }).status;
		if (typeof status === "number") {
			return status;
		}
	}
	return undefined;
}

export function isReadOnlyStatement(query: string): boolean {
	return READ_ONLY_STATEMENT.test(query);
}

export function isRetryableLibsqlError(
	error: unknown,
	readOnly: boolean,
): boolean {
	const codes = errorCodes(error);
	if (codes.some((code) => CONNECT_ERROR_CODES.has(code))) {
		return true;
	}
	if (!readOnly) {
		return false;
	}
	if (codes.some((code) => READ_RETRY_ERROR_CODES.has(code))) {
		return true;
	}
	const status = extractHttpStatus(error);
	return status !== undefined && READ_RETRY_HTTP_STATUSES.has(status);
}

// An abort while the response body streams rejects with the signal's bare
// TimeoutError instead of passing through the timeout fetch wrapper.
function normalizeLibsqlError(error: unknown, timeoutMs: number): unknown {
	if (error instanceof LibsqlTimeoutError) {
		return error;
	}
	const timedOut = errorChain(error).some(
		(entry) => entry.name === "TimeoutError",
	);
	return timedOut ? new LibsqlTimeoutError(timeoutMs, error) : error;
}

export async function withLibsqlRetry<T>(
	options: { readOnly: boolean; timeoutMs: number; databaseId: string },
	run: () => Promise<T>,
): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await run();
		} catch (rawError) {
			const error = normalizeLibsqlError(rawError, options.timeoutMs);
			if (
				attempt >= MAX_ATTEMPTS ||
				!isRetryableLibsqlError(error, options.readOnly)
			) {
				throw error;
			}
			logger.warn("Retrying libSQL request", {
				databaseId: options.databaseId,
				readOnly: options.readOnly,
				attempt,
				errorCode: extractErrorCode(error),
				httpStatus: extractHttpStatus(error),
			});
			await new Promise((resolve) =>
				setTimeout(resolve, RETRY_BASE_DELAY_MS * (1 + Math.random())),
			);
		}
	}
}

async function runQuery<T>(
	placement: LibsqlPlacement,
	readOnly: boolean,
	run: (client: Client) => Promise<T>,
): Promise<T> {
	const timeoutMs = readOnly ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS;
	const client = getClient(placement, timeoutMs);
	return await withLibsqlRetry(
		{ readOnly, timeoutMs, databaseId: placement.databaseId },
		() => run(client),
	);
}

function trimTrailingSlash(url: string): string {
	return url.replace(/\/+$/, "");
}

function toDbResult(rs: ResultSet, durationMs: number): DbResult {
	const rowsAffected = Number(rs.rowsAffected);

	return {
		results: normalizeDbRows(
			rs.rows.map((row) => ({ ...row })) as Record<string, unknown>[],
		),
		success: true,
		meta: {
			duration: durationMs,
			rows_read: rs.rows.length,
			rows_written: rowsAffected,
			changes: rowsAffected,
			// libSQL leaves `lastInsertRowid` undefined for anything that is not
			// an INSERT into a rowid table; D1 reports 0 there.
			last_row_id: Number(rs.lastInsertRowid ?? 0),
			changed_db: rowsAffected > 0,
		},
	};
}

export async function executeStatement(
	placement: LibsqlPlacement,
	query: string,
	params: unknown[] = [],
): Promise<DbResult> {
	const start = performance.now();
	const rs = await runQuery(placement, isReadOnlyStatement(query), (client) =>
		client.execute({
			sql: query,
			args: params as InValue[],
		}),
	);
	return toDbResult(rs, performance.now() - start);
}

export async function executeBatch(
	placement: LibsqlPlacement,
	statements: Array<{ query: string; params?: unknown[] }>,
): Promise<DbResult[]> {
	const readOnly =
		statements.length > 0 &&
		statements.every((statement) => isReadOnlyStatement(statement.query));
	const start = performance.now();
	const results = await runQuery(placement, readOnly, (client) =>
		client.batch(
			statements.map((statement) => ({
				sql: statement.query,
				args: (statement.params ?? []) as InValue[],
			})),
		),
	);
	const duration = performance.now() - start;
	return results.map((rs) => toDbResult(rs, duration));
}

export async function dumpNamespace(
	placement: LibsqlPlacement,
): Promise<Uint8Array> {
	const httpUrl = trimTrailingSlash(placement.url).replace(
		/^libsql:/,
		"https:",
	);
	const headers: Record<string, string> = {};
	if (placement.authToken) {
		headers.Authorization = `Bearer ${placement.authToken}`;
	}

	const response = await fetch(`${httpUrl}/dump`, { headers });
	if (!response.ok) {
		throw new Error(
			`libSQL dump failed (${response.status}): ${await response.text()}`,
		);
	}

	return new Uint8Array(await response.arrayBuffer());
}

/** libSQL migrate sends OFF, BEGIN, SQL, COMMIT/ROLLBACK, ON on one stream. */
export async function executeMigration(
	placement: LibsqlPlacement,
	statements: string[],
): Promise<void> {
	const guarded = guardedMigrationStatements(statements);
	await getClient(placement).migrate(guarded);
}
