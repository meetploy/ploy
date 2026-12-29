import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe } from "node:diagnostics_channel";
import { setTimeout as sleep } from "node:timers/promises";

import {
	type Client,
	type InValue,
	type ResultSet,
	createClient,
} from "@libsql/client";

import { recordDbResponseMemoryError } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import {
	DB_RETRY_DELAY_MAX_MS,
	normalizeDbRows,
	planDbAttempts,
} from "@meetploy/shared";

import { guardedMigrationStatements } from "./migration.js";
import {
	DatabaseBusyError,
	type EndStatement,
	StatementLimit,
	type StatementOutcome,
	readMaxUnansweredStatements,
} from "./statement-limit.js";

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

/**
 * How long one DB request may take. Everything a request runs shares its
 * deadline, which ends before the caller's own (see `db-budget.ts` in
 * @meetploy/shared), so an answer always finds the caller still waiting.
 */
export interface DbDeadline {
	budgetMs: number;
	/** `performance.now()` when the request arrived. */
	startedAt: number;
	/** `performance.now()` by which the request must be answered. */
	answerBy: number;
	requestId?: string;
	/** Whether the caller has hung up. */
	callerLeft: () => boolean;
	/** Aborts when the caller hangs up, so that a held back statement is dropped. */
	callerSignal?: AbortSignal;
	/** Not worth waiting for: it is sent at once or not at all. */
	optional?: boolean;
}

export function startDbDeadline(
	budgetMs: number,
	options: {
		startedAt?: number;
		requestId?: string;
		callerLeft?: () => boolean;
		callerSignal?: AbortSignal;
	} = {},
): DbDeadline {
	const startedAt = options.startedAt ?? performance.now();
	return {
		budgetMs,
		startedAt,
		answerBy: startedAt + planDbAttempts(budgetMs).answerWithinMs,
		requestId: options.requestId,
		callerLeft:
			options.callerLeft ?? (() => options.callerSignal?.aborted ?? false),
		callerSignal: options.callerSignal,
	};
}

function remainingMs(deadline: DbDeadline): number {
	return Math.floor(deadline.answerBy - performance.now());
}

const MAX_WRITE_ATTEMPTS = 2;

// Failures before the request reached the server: retrying cannot apply a
// statement twice. Holds because the client sends every operation, batches and
// migrations included, as a single request.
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
const UNANSWERED_ERROR_CODES = new Set([
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
	"ETIMEDOUT",
]);
/** A second copy of a read is not worth sending with less time than this. */
const SECOND_COPY_MIN_MS = 100;
const READ_RETRY_HTTP_STATUSES = new Set([502, 503, 504]);

const READ_ONLY_STATEMENT =
	/^(?:\s|--[^\n]*(?:\n|$)|\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/)*(?:EXPLAIN\s+(?:QUERY\s+PLAN\s+)?)?SELECT\b/i;

export class LibsqlTimeoutError extends Error {
	public readonly code = "ETIMEDOUT";

	public constructor(
		timeoutMs: number,
		cause?: unknown,
		message = `libSQL request timed out after ${timeoutMs}ms`,
	) {
		super(message, { cause });
		this.name = "LibsqlTimeoutError";
	}
}

/** The request ran out of time before it was sent, so nothing was applied. */
export class LibsqlNotSentError extends LibsqlTimeoutError {
	public constructor(budgetMs: number) {
		super(
			budgetMs,
			undefined,
			`DB request ran out of its ${budgetMs}ms before it was sent to libSQL`,
		);
		this.name = "LibsqlNotSentError";
	}
}

/** The connection was given up before the request went out on it. */
export class LibsqlConnectTimeoutError extends Error {
	/** The code of undici for the same thing. */
	public readonly code = "UND_ERR_CONNECT_TIMEOUT";

	public constructor(waitedMs: number) {
		super(
			`No connection to libSQL after ${Math.round(waitedMs)}ms, so nothing was sent`,
		);
		this.name = "LibsqlConnectTimeoutError";
	}
}

interface Transmission {
	created?: boolean;
	sent?: boolean;
}

// Node reports when `fetch` has created a request, and right before it writes
// the first byte of it to a connection. A request that is aborted in between is
// never written, also when its connection still comes about.
const transmission = new AsyncLocalStorage<Transmission>();
const transmissions = new WeakMap<object, Transmission>();
/** A runtime that never reports the second event would make all look unsent. */
let reportsWhatIsSent = false;
subscribe("undici:request:create", (message) => {
	const current = transmission.getStore();
	if (current) {
		current.created = true;
		transmissions.set((message as { request: object }).request, current);
	}
});
subscribe("undici:client:sendHeaders", (message) => {
	reportsWhatIsSent = true;
	const current = transmissions.get((message as { request: object }).request);
	if (current) {
		current.sent = true;
	}
});

export function createTimeoutFetch(
	timeoutMs: number,
	baseFetch: typeof fetch = fetch,
	cancel?: AbortSignal,
	connectTimeoutMs = Number.POSITIVE_INFINITY,
): typeof fetch {
	return async (input, init) => {
		const timeout = AbortSignal.timeout(timeoutMs);
		const connectTimeout = new AbortController();
		const signals = [timeout, connectTimeout.signal];
		if (cancel) {
			signals.push(cancel);
		}
		if (input instanceof Request) {
			signals.push(input.signal);
		}
		if (init?.signal) {
			signals.push(init.signal);
		}

		const startedAt = performance.now();
		const request: Transmission = {};
		const isConnecting = () =>
			reportsWhatIsSent && request.created && !request.sent;
		const connectTimer =
			connectTimeoutMs < timeoutMs
				? setTimeout(() => {
						// After a pause of the process, a connection may be ready by now.
						setImmediate(() => {
							if (isConnecting()) {
								connectTimeout.abort();
							}
						});
					}, connectTimeoutMs)
				: undefined;
		try {
			return await transmission.run(request, () =>
				baseFetch(input, { ...init, signal: AbortSignal.any(signals) }),
			);
		} catch (error) {
			if (
				connectTimeout.signal.aborted ||
				(timeout.aborted && isConnecting())
			) {
				throw new LibsqlConnectTimeoutError(performance.now() - startedAt);
			}
			if (timeout.aborted) {
				throw new LibsqlTimeoutError(timeoutMs, error);
			}
			throw error;
		} finally {
			clearTimeout(connectTimer);
		}
	};
}

/**
 * What the server metered for one statement. Turso bills `rows_read` as every
 * row a statement scans, not the rows it returns, and `rows_written` as every
 * row it writes including index entries.
 */
export interface StatementUsage {
	rowsRead: number;
	rowsWritten: number;
	durationMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function statementUsage(result: unknown): StatementUsage | undefined {
	if (!isRecord(result)) {
		return undefined;
	}
	const { rows_read, rows_written, query_duration_ms } = result;
	if (typeof rows_read !== "number" || typeof rows_written !== "number") {
		return undefined;
	}
	return {
		rowsRead: rows_read,
		rowsWritten: rows_written,
		durationMs:
			typeof query_duration_ms === "number" ? query_duration_ms : undefined,
	};
}

/**
 * Per-statement usage from a Hrana `/pipeline` response body, in request
 * order. Each step of a batch gets an entry; steps that did not run, and
 * servers that do not report usage, yield `undefined`.
 */
export function readHranaPipelineUsage(
	body: unknown,
): Array<StatementUsage | undefined> {
	if (!isRecord(body) || !Array.isArray(body.results)) {
		return [];
	}
	const usage: Array<StatementUsage | undefined> = [];
	for (const entry of body.results) {
		const response = isRecord(entry) ? entry.response : undefined;
		if (!isRecord(response) || !isRecord(response.result)) {
			continue;
		}
		if (response.type === "execute") {
			usage.push(statementUsage(response.result));
		} else if (
			response.type === "batch" &&
			Array.isArray(response.result.step_results)
		) {
			usage.push(...response.result.step_results.map(statementUsage));
		}
	}
	return usage;
}

/**
 * @libsql/client decodes the Hrana pipeline response without the usage
 * fields, so read them from the body on its way into the client.
 */
export function createUsageCapturingFetch(
	baseFetch: typeof fetch,
	onUsage: (usage: Array<StatementUsage | undefined>) => void,
): typeof fetch {
	return async (input, init) => {
		const response = await baseFetch(input, init);
		const url = input instanceof Request ? input.url : String(input);
		if (!response.ok || !new URL(url).pathname.endsWith("/pipeline")) {
			return response;
		}
		const readJson = response.json.bind(response);
		response.json = async () => {
			const body: unknown = await readJson();
			onUsage(readHranaPipelineUsage(body));
			return body;
		};
		return response;
	};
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
	return isResponseMemoryError(error)
		? RESPONSE_MEMORY_ERROR_CODE
		: errorCodes(error).at(-1);
}

/** Stands in logs for an error that libSQL itself calls `SQLITE_UNKNOWN`. */
const RESPONSE_MEMORY_ERROR_CODE = "DB_RESPONSE_MEMORY";

/**
 * Whether the server refused the answer for lack of memory. It says so in the
 * body of an HTTP 200, like any error of a statement. The message has to start
 * with it, since other errors quote the SQL.
 */
function isResponseMemoryError(error: unknown): boolean {
	return errorChain(error).some(
		(entry) =>
			entry.name === "ResponseError" &&
			(entry as { code?: unknown }).code === "SQLITE_UNKNOWN" &&
			/^Resource exhausted\b.*\bmem_hrana_response\b/.test(entry.message),
	);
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

/**
 * Whether a query is certainly a single `SELECT`, or the `EXPLAIN` of one.
 * Reads may be sent twice, so anything in doubt counts as a write, including a
 * query with a semicolon anywhere but at its end, even inside a string or a
 * comment.
 */
export function isReadOnlyStatement(query: string): boolean {
	const semicolon = query.indexOf(";");
	return (
		READ_ONLY_STATEMENT.test(query) &&
		(semicolon === -1 || /^[\s;]*$/.test(query.slice(semicolon)))
	);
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

/**
 * Whether the connection was given up. It says as much about the database as
 * silence does, so it counts as no answer: else a stall in which every
 * connection hangs would open more and more of them.
 */
function isConnectTimeoutError(error: unknown): boolean {
	return errorChain(error).some(
		(entry) => entry instanceof LibsqlConnectTimeoutError,
	);
}

function failedStatementOutcome(error: unknown): StatementOutcome {
	if (
		error instanceof LibsqlTimeoutError ||
		isConnectTimeoutError(error) ||
		extractHttpStatus(error) === 504 ||
		errorCodes(error).some((code) => UNANSWERED_ERROR_CODES.has(code))
	) {
		return "unanswered";
	}
	return isRetryableLibsqlError(error, true) ? "failed" : "answered";
}

/** Whether a request failed before any of its statements was sent. */
export function isNotSentError(error: unknown): boolean {
	return (
		error instanceof LibsqlNotSentError ||
		error instanceof DatabaseBusyError ||
		isConnectTimeoutError(error)
	);
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

interface QueryOptions {
	databaseId: string;
	deadline: DbDeadline;
	/** The query, or the first one of a batch. */
	sql?: string;
	/** Not a batch, whose statements share a transaction. */
	singleStatement?: boolean;
}

type RunAttempt<T> = (timeoutMs: number, cancel?: AbortSignal) => Promise<T>;

export const statementLimit = new StatementLimit(
	readMaxUnansweredStatements(
		process.env.DB_MAX_UNANSWERED_STATEMENTS,
		(invalid) => {
			logger.warn("Invalid DB statement limit configuration, using fallback", {
				...invalid,
			});
		},
	),
);

/** Waits until a statement, or one batch, may be sent. */
async function openStatement({
	databaseId,
	deadline,
	sql,
}: QueryOptions): Promise<EndStatement> {
	if (!deadline.optional) {
		return await statementLimit.open(databaseId, deadline, sql);
	}
	const end = statementLimit.openNow(databaseId, sql);
	if (!end) {
		throw new DatabaseBusyError();
	}
	return end;
}

async function settleAttempt<T>(
	deadline: DbDeadline,
	end: EndStatement,
	run: RunAttempt<T>,
	cancel?: AbortSignal,
): Promise<Settled<T>> {
	const timeoutMs = remainingMs(deadline);
	if (timeoutMs <= 0) {
		end("failed");
		return { ok: false, error: new LibsqlNotSentError(deadline.budgetMs) };
	}
	try {
		const value = await run(timeoutMs, cancel);
		end("answered");
		return { ok: true, value };
	} catch (caught) {
		const error = normalizeLibsqlError(caught, timeoutMs);
		end(cancel?.aborted ? "unanswered" : failedStatementOutcome(error));
		return { ok: false, error };
	}
}

function unwrap<T>(settled: Settled<T>): T {
	if (settled.ok) {
		return settled.value;
	}
	throw settled.error;
}

function logRetry(
	options: QueryOptions,
	readOnly: boolean,
	error: unknown,
	attempt = 1,
): void {
	logger.warn("Retrying libSQL request", {
		databaseId: options.databaseId,
		request_id: options.deadline.requestId,
		readOnly,
		attempt,
		durationMs: Math.round(performance.now() - options.deadline.startedAt),
		budgetMs: options.deadline.budgetMs,
		errorCode: extractErrorCode(error),
		httpStatus: extractHttpStatus(error),
	});
}

async function retryDelay(): Promise<void> {
	await sleep((DB_RETRY_DELAY_MAX_MS / 2) * (1 + Math.random()));
}

/**
 * Runs a read, sending it a second time when the first attempt fails in
 * transit or stays silent for the budget's attempt limit. A single statement is
 * also sent again when the server refuses its answer for lack of memory.
 *
 * For a waiting worker, a silent read gets an early copy on top. It changes
 * nothing about when the second attempt is sent, so a stall that swallows the
 * early copy costs no read its second attempt. No read is sent more than three
 * times.
 *
 * A silent first attempt keeps running next to the second and the first answer
 * wins: a query that is merely slow still gets the whole budget, instead of
 * being cancelled and started over. When the database has reached the limit of
 * unanswered statements, the second attempt waits until it answers something.
 * Nothing more is sent for a caller that has hung up.
 */
export async function runLibsqlRead<T>(
	options: QueryOptions,
	run: RunAttempt<T>,
): Promise<T> {
	const { deadline } = options;
	const { readAttempts, readAttemptMs, earlyReadCopyMs } = planDbAttempts(
		deadline.budgetMs,
	);
	const answerBy = deadline.answerBy - SECOND_COPY_MIN_MS;
	const isRefused = (settled: Settled<T>) =>
		!settled.ok && isResponseMemoryError(settled.error);
	const isAnswer = (settled: Settled<T>) =>
		settled.ok ||
		settled.error instanceof LibsqlNotSentError ||
		!(
			isRetryableLibsqlError(settled.error, true) ||
			(options.singleStatement && isRefused(settled))
		);
	let requests = 0;
	let refused = false;
	const finish = (settled: Settled<T>): T => {
		if (refused) {
			recordDbResponseMemoryError(
				requests === 1
					? "not_retried"
					: isAnswer(settled) && !isRefused(settled)
						? "retried_answered"
						: "retried_failed",
			);
		}
		return unwrap(settled);
	};
	const endFirst = await openStatement(options);
	const cancel = new AbortController();
	const stopSecond = new AbortController();
	/** Drops the early copy, unless it was sent. */
	const stopEarly = new AbortController();
	const openCopy = async (stop: AbortSignal) =>
		await statementLimit
			.openSecond(
				options.databaseId,
				{ ...deadline, answerBy },
				stop,
				options.sql,
			)
			.catch(() => undefined);
	try {
		const attempt = async (end: EndStatement, onResult?: () => void) => {
			const settled = await settleAttempt(
				deadline,
				end,
				async (timeoutMs, signal) => {
					requests++;
					const value = await run(timeoutMs, signal);
					onResult?.();
					return value;
				},
				cancel.signal,
			);
			refused ||= isRefused(settled);
			return settled;
		};
		const first = attempt((outcome) => {
			// Before its answer releases what waits, the second copy included. A first
			// copy that ended without one still leaves the second to be sent.
			if (outcome === "answered") {
				stopSecond.abort();
				stopEarly.abort();
			}
			endFirst(outcome);
		});
		if (readAttempts === 1) {
			return finish(await first);
		}

		const sendAgain = async (failed: Settled<T>): Promise<Settled<T>> => {
			if (remainingMs(deadline) <= DB_RETRY_DELAY_MAX_MS) {
				return failed;
			}
			await retryDelay();
			if (deadline.callerLeft() || cancel.signal.aborted) {
				return failed;
			}
			const end = await openStatement(options).catch(() => undefined);
			if (!end) {
				return failed;
			}
			if (cancel.signal.aborted) {
				end("failed");
				return failed;
			}
			logRetry(options, true, failed.ok ? undefined : failed.error, requests);
			const again = await attempt(end);
			// The first one was sent, so the read as a whole was.
			return !again.ok && isNotSentError(again.error) ? failed : again;
		};

		const sendEarly = async (
			afterMs: number,
		): Promise<Settled<T> | undefined> => {
			await sleep(afterMs, undefined, { signal: stopEarly.signal }).catch(
				() => undefined,
			);
			if (
				stopEarly.signal.aborted ||
				deadline.callerLeft() ||
				performance.now() >= answerBy
			) {
				return undefined;
			}
			const end = await openCopy(stopEarly.signal);
			if (!end) {
				return undefined;
			}
			logRetry(options, true, new LibsqlTimeoutError(afterMs), requests);
			const settled = await attempt(end, () => {
				// Before its answer releases what waits: the read is done.
				cancel.abort();
				stopSecond.abort();
			});
			return !settled.ok && settled.error instanceof LibsqlNotSentError
				? undefined
				: settled;
		};
		const sendSecond = async () => {
			const end = await openCopy(stopSecond.signal);
			if (!end) {
				const settled = await first;
				return isRefused(settled) && !isAnswer(settled)
					? await sendAgain(settled)
					: settled;
			}
			logRetry(options, true, new LibsqlTimeoutError(readAttemptMs), requests);
			const settled = await attempt(end);
			// The first one was sent, so the read as a whole was.
			return !settled.ok && isNotSentError(settled.error)
				? await first
				: settled;
		};
		const twoAttempts = async (): Promise<Settled<T>> => {
			const settled = await Promise.race([
				first,
				sleep(readAttemptMs, undefined, { signal: cancel.signal }).catch(
					() => undefined,
				),
			]);
			// From here on, the second attempt takes the place of an early copy that
			// was not sent.
			stopEarly.abort();
			if (settled) {
				return isAnswer(settled) ? settled : await sendAgain(settled);
			}
			if (
				cancel.signal.aborted ||
				deadline.callerLeft() ||
				performance.now() >= answerBy
			) {
				return await first;
			}
			const second = sendSecond();
			const winner = await Promise.race([first, second]);
			if (isAnswer(winner)) {
				return winner;
			}
			const [firstResult, secondResult] = await Promise.all([first, second]);
			return isAnswer(firstResult) ? firstResult : secondResult;
		};

		const attempts = twoAttempts();
		if (earlyReadCopyMs === undefined) {
			return finish(await attempts);
		}
		const early = sendEarly(earlyReadCopyMs);
		const winner = await Promise.race([attempts, early]);
		if (winner && isAnswer(winner)) {
			return finish(winner);
		}
		const settled = await attempts;
		if (isAnswer(settled)) {
			return finish(settled);
		}
		const earlySettled = await early;
		if (!earlySettled) {
			return finish(settled);
		}
		// When only the early copy was sent, the read as a whole was.
		const onlyEarlySent = !settled.ok && isNotSentError(settled.error);
		return finish(
			isAnswer(earlySettled) || onlyEarlySent ? earlySettled : settled,
		);
	} finally {
		stopEarly.abort();
		cancel.abort();
	}
}

/**
 * - `committed`: the server confirmed the write.
 * - `rejected`: the server answered with an error, so nothing was applied.
 * - `not_sent`: the write never reached the server.
 * - `unknown`: it was sent and no answer came back. It may have committed.
 */
type WriteOutcome = "committed" | "rejected" | "not_sent" | "unknown";

function failedWriteOutcome(error: unknown): WriteOutcome {
	if (
		isNotSentError(error) ||
		errorCodes(error).some((code) => CONNECT_ERROR_CODES.has(code))
	) {
		return "not_sent";
	}
	const status = extractHttpStatus(error);
	const answered =
		(status !== undefined && status < 500) ||
		errorChain(error).some((entry) => entry.name === "ResponseError");
	return answered ? "rejected" : "unknown";
}

/**
 * Leaves a line for every write whose caller cannot know what became of it:
 * the server never answered, the write was never sent, or the caller hung up.
 */
function logUnsettledWrite(
	{ databaseId, deadline }: QueryOptions,
	outcome: WriteOutcome,
	error?: unknown,
): void {
	const callerLeft = deadline.callerLeft();
	if (!callerLeft && (outcome === "committed" || outcome === "rejected")) {
		return;
	}
	logger.warn(callerLeft ? "DB write abandoned" : "DB write stalled", {
		databaseId,
		request_id: deadline.requestId,
		durationMs: Math.round(performance.now() - deadline.startedAt),
		budgetMs: deadline.budgetMs,
		outcome,
		mayHaveCommitted: outcome === "unknown" || outcome === "committed",
		errorCode: error === undefined ? undefined : extractErrorCode(error),
		httpStatus: extractHttpStatus(error),
	});
}

/**
 * Runs a write once, for as long as the budget allows. It is sent again only
 * when the first attempt never reached the server. A caller that hangs up does
 * not cancel it, since that would only make the outcome unknowable.
 */
export async function runLibsqlWrite<T>(
	options: QueryOptions,
	run: RunAttempt<T>,
): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		const end = await openStatement(options);
		const settled = await settleAttempt(options.deadline, end, run);
		if (settled.ok) {
			logUnsettledWrite(options, "committed");
			return settled.value;
		}
		const { error } = settled;
		if (isResponseMemoryError(error)) {
			recordDbResponseMemoryError("not_retried");
		}
		if (
			attempt < MAX_WRITE_ATTEMPTS &&
			isRetryableLibsqlError(error, false) &&
			remainingMs(options.deadline) > DB_RETRY_DELAY_MAX_MS
		) {
			logRetry(options, false, error);
			await retryDelay();
			continue;
		}
		const outcome = failedWriteOutcome(error);
		logUnsettledWrite(options, outcome, error);
		if (outcome === "unknown" && error instanceof LibsqlTimeoutError) {
			throw new LibsqlTimeoutError(
				options.deadline.budgetMs,
				error,
				"libSQL did not answer the write in time; it may have been applied",
			);
		}
		throw error;
	}
}

type OnFailedUsage = (usage: StatementUsage[]) => void;

// Each query gets its own client so the usage its pipeline reports cannot mix
// with a concurrent query's. Creating an HTTP client is cheap: connections are
// pooled by the global fetch dispatcher, not by the client.
async function runQuery<T>(
	placement: LibsqlPlacement,
	{
		readOnly,
		singleStatement,
	}: { readOnly: boolean; singleStatement: boolean },
	deadline: DbDeadline,
	sql: string | undefined,
	run: (client: Client) => Promise<T>,
	onFailedUsage?: OnFailedUsage,
): Promise<{ value: T; usage: Array<StatementUsage | undefined> }> {
	const attempt = async (timeoutMs: number, cancel?: AbortSignal) => {
		const usage: Array<StatementUsage | undefined> = [];
		const client = createClient({
			url: placement.url,
			authToken: placement.authToken,
			fetch: createUsageCapturingFetch(
				createTimeoutFetch(
					timeoutMs,
					fetch,
					cancel,
					planDbAttempts(deadline.budgetMs).connectTimeoutMs,
				),
				(entries) => usage.push(...entries),
			),
		});
		try {
			return { value: await run(client), usage };
		} catch (error) {
			onFailedUsage?.(usage.filter((entry) => entry !== undefined));
			throw error;
		} finally {
			client.close();
		}
	};
	const options = {
		databaseId: placement.databaseId,
		deadline,
		sql,
		singleStatement,
	};
	return readOnly
		? await runLibsqlRead(options, attempt)
		: await runLibsqlWrite(options, attempt);
}

function trimTrailingSlash(url: string): string {
	return url.replace(/\/+$/, "");
}

/**
 * Without server-reported usage (a server that predates it), fall back to the
 * rows returned and affected. That undercounts scans, so it is only a floor.
 */
function returnedRowsUsage(rs: ResultSet): StatementUsage {
	return {
		rowsRead: rs.rows.length,
		rowsWritten: Number(rs.rowsAffected),
	};
}

function toDbResult(
	rs: ResultSet,
	usage: StatementUsage | undefined,
	wallClockMs: number,
): DbResult {
	const rowsAffected = Number(rs.rowsAffected);
	const metered = usage ?? returnedRowsUsage(rs);

	return {
		results: normalizeDbRows(
			rs.rows.map((row) => ({ ...row })) as Record<string, unknown>[],
		),
		success: true,
		meta: {
			duration: metered.durationMs ?? wallClockMs,
			rows_read: metered.rowsRead,
			rows_written: metered.rowsWritten,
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
	params: unknown[],
	deadline: DbDeadline,
): Promise<DbResult> {
	const start = performance.now();
	const { value: rs, usage } = await runQuery(
		placement,
		{ readOnly: isReadOnlyStatement(query), singleStatement: true },
		deadline,
		query,
		(client) =>
			client.execute({
				sql: query,
				args: params as InValue[],
			}),
	);
	return toDbResult(rs, usage[0], performance.now() - start);
}

/**
 * @libsql/client runs a batch as one Hrana batch of BEGIN, the statements,
 * COMMIT and a conditional ROLLBACK, so statement `i` is step `i + 1`.
 */
const BATCH_LEADING_STEPS = 1;

/**
 * `onFailedUsage` receives what the server metered for the steps that ran in a
 * batch that ends in an error.
 */
export async function executeBatch(
	placement: LibsqlPlacement,
	statements: Array<{ query: string; params?: unknown[] }>,
	deadline: DbDeadline,
	onFailedUsage?: OnFailedUsage,
): Promise<DbResult[]> {
	const readOnly =
		statements.length > 0 &&
		statements.every((statement) => isReadOnlyStatement(statement.query));
	const start = performance.now();
	const { value: results, usage } = await runQuery(
		placement,
		{ readOnly, singleStatement: false },
		deadline,
		statements[0]?.query,
		(client) =>
			client.batch(
				statements.map((statement) => ({
					sql: statement.query,
					args: (statement.params ?? []) as InValue[],
				})),
			),
		onFailedUsage,
	);
	const duration = performance.now() - start;
	const statementUsage =
		usage.length >= results.length + BATCH_LEADING_STEPS
			? usage.slice(BATCH_LEADING_STEPS)
			: [];
	return results.map((rs, index) =>
		toDbResult(rs, statementUsage[index], duration),
	);
}

export async function dumpNamespace(
	placement: LibsqlPlacement,
	deadline: DbDeadline,
): Promise<Uint8Array> {
	const httpUrl = trimTrailingSlash(placement.url).replace(
		/^libsql:/,
		"https:",
	);
	const headers: Record<string, string> = {};
	if (placement.authToken) {
		headers.Authorization = `Bearer ${placement.authToken}`;
	}

	const options = { databaseId: placement.databaseId, deadline };
	const { connectTimeoutMs } = planDbAttempts(deadline.budgetMs);
	const send = async () =>
		await settleAttempt(
			deadline,
			await openStatement(options),
			async (timeoutMs) => {
				const response = await createTimeoutFetch(
					timeoutMs,
					fetch,
					undefined,
					connectTimeoutMs,
				)(`${httpUrl}/dump`, { headers });
				if (!response.ok) {
					throw Object.assign(
						new Error(
							`libSQL dump failed (${response.status}): ${await response.text()}`,
						),
						{ status: response.status },
					);
				}
				return new Uint8Array(await response.arrayBuffer());
			},
		);
	const first = await send();
	if (
		first.ok ||
		!isConnectTimeoutError(first.error) ||
		remainingMs(deadline) <= DB_RETRY_DELAY_MAX_MS
	) {
		return unwrap(first);
	}
	logRetry(options, true, first.error);
	await retryDelay();
	return unwrap(await send());
}

/** libSQL migrate sends OFF, BEGIN, SQL, COMMIT/ROLLBACK, ON on one stream. */
export async function executeMigration(
	placement: LibsqlPlacement,
	statements: string[],
	deadline: DbDeadline,
): Promise<void> {
	const guarded = guardedMigrationStatements(statements);
	await runQuery(
		placement,
		{ readOnly: false, singleStatement: false },
		deadline,
		statements[0],
		async (client) => await client.migrate(guarded),
	);
}
