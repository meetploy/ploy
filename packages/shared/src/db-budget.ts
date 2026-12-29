/**
 * The one place that says how long a DB request may take.
 *
 * Every caller of the DB service picks a budget here and sends it with the
 * request ({@link dbRequestBudget}). The service derives its own limits from
 * that number ({@link planDbAttempts}), so it always answers before the caller
 * gives up and the two sides cannot drift apart.
 */

/** Milliseconds the caller waits for the whole DB request, retry included. */
export const DB_BUDGET_HEADER = "X-Ploy-Db-Budget-Ms";

/**
 * Set to `true` on a DB error when no statement of the request was sent, so it
 * is safe to send again. Without it, a write may have been applied.
 */
export const DB_NOT_SENT_HEADER = "X-Ploy-Db-Not-Sent";

/** Kept back from every budget for the answer to travel to the caller. */
export const DB_ANSWER_RESERVE_MS = 500;

/** Longest pause before a read that failed outright is sent again. */
export const DB_RETRY_DELAY_MAX_MS = 500;

/**
 * How long the handler waits for a customer worker's DB call, and how long a
 * worker waits for the platform services that query a database on its behalf.
 */
export const DB_SERVICE_TIMEOUT_MS = 10_000;

export const DB_BUDGETS_MS = {
	/** A customer worker's own query, sent by the handler. */
	worker: DB_SERVICE_TIMEOUT_MS,
	/** Queries by services that must themselves answer a waiting worker. */
	platform: DB_SERVICE_TIMEOUT_MS - DB_ANSWER_RESERVE_MS,
	/**
	 * Dashboard and API work (SQL console, table browser, user import, database
	 * reset) and first-use table setup.
	 */
	console: 30_000,
	/** Deploy-time schema changes and customer migrations. */
	longRunning: 300_000,
} as const;

/** A read that got no answer for this long is sent again, however long the budget. */
const MAX_READ_ATTEMPT_MS = 15_000;
/**
 * When a worker waits, one more copy of a silent read is sent this early. Turso
 * answers nearly every read far sooner, so it is most likely lost. A stall can
 * outlast this copy too, so it comes on top of the later one. Longer budgets
 * have none, because their queries are often slow for good reasons.
 */
const EARLY_READ_COPY_MS = 1_500;
/** Below this, splitting a budget in two leaves neither attempt a fair chance. */
const MIN_READ_ATTEMPT_MS = 250;
/**
 * A new connection, with DNS and TLS, normally takes well under a second. One
 * that takes longer than this hangs, and there is still time for another. A
 * longer budget gives it more, up to what `fetch` allows by itself.
 */
const MIN_CONNECT_TIMEOUT_MS = 3_000;
const MAX_CONNECT_TIMEOUT_MS = 10_000;

export interface DbAttemptPlan {
	/** Time the service has to answer, counted from the request's arrival. */
	answerWithinMs: number;
	/** How often a read is sent at most, early copy aside. A write is sent once. */
	readAttempts: 1 | 2;
	/** Silence after which the second read is sent. */
	readAttemptMs: number;
	/** Silence after which an extra copy of the read is sent before that. */
	earlyReadCopyMs?: number;
	/** When a connection that hangs is given up for another. */
	connectTimeoutMs: number;
}

export function planDbAttempts(budgetMs: number): DbAttemptPlan {
	const answerWithinMs = Math.max(1, budgetMs - DB_ANSWER_RESERVE_MS);
	const readAttemptMs = Math.min(
		MAX_READ_ATTEMPT_MS,
		Math.floor((answerWithinMs - DB_RETRY_DELAY_MAX_MS) / 2),
	);
	const connectTimeoutMs = Math.min(
		MAX_CONNECT_TIMEOUT_MS,
		Math.max(MIN_CONNECT_TIMEOUT_MS, Math.floor(answerWithinMs / 3)),
	);
	return {
		answerWithinMs,
		connectTimeoutMs,
		...(readAttemptMs >= MIN_READ_ATTEMPT_MS
			? { readAttempts: 2, readAttemptMs }
			: { readAttempts: 1, readAttemptMs: answerWithinMs }),
		...(budgetMs <= DB_SERVICE_TIMEOUT_MS &&
		readAttemptMs >= 2 * EARLY_READ_COPY_MS
			? { earlyReadCopyMs: EARLY_READ_COPY_MS }
			: {}),
	};
}

/** The header and the abort signal of one DB request, from the same number. */
export function dbRequestBudget(budgetMs: number): {
	headers: Record<string, string>;
	signal: AbortSignal;
} {
	return {
		headers: { [DB_BUDGET_HEADER]: String(budgetMs) },
		signal: AbortSignal.timeout(budgetMs),
	};
}

/** The budget a request declares, or `fallbackMs` when it declares none. */
export function parseDbBudget(
	header: string | null | undefined,
	fallbackMs: number,
): number {
	const budgetMs = Number(header);
	return Number.isSafeInteger(budgetMs) && budgetMs > 0
		? Math.min(budgetMs, DB_BUDGETS_MS.longRunning)
		: fallbackMs;
}
