import { createHash } from "node:crypto";

import {
	type DbStatementCounts,
	recordDbStatement,
} from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";

import type { DbDeadline } from "./libsql.js";

/**
 * How many statements in a row a database may leave without a single answer
 * before further ones wait. Any answer starts the count again and releases
 * everything that waits, however slow it is. A larger burst on a quiet database
 * therefore waits for its first answer. That costs statements only when they
 * all take many seconds and nothing else is answered in between.
 */
export const DEFAULT_MAX_UNANSWERED_STATEMENTS = 100;

/** How often a database that answers nothing gets one more statement. */
const TEST_INTERVAL_MS = 2_000;

/** A statement without an answer is no longer counted after this long. */
const FORGET_UNANSWERED_MS = 300_000;

/** `off` removes the limit. */
export function readMaxUnansweredStatements(
	value: string | undefined,
	onInvalid?: (invalid: {
		envVar: string;
		value: string;
		fallback: number;
	}) => void,
): number {
	const trimmed = value?.trim().toLowerCase();
	if (!trimmed) {
		return DEFAULT_MAX_UNANSWERED_STATEMENTS;
	}
	if (trimmed === "off") {
		return Number.POSITIVE_INFINITY;
	}
	const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : 0;
	if (parsed > 0 && Number.isSafeInteger(parsed)) {
		return parsed;
	}
	onInvalid?.({
		envVar: "DB_MAX_UNANSWERED_STATEMENTS",
		value: trimmed,
		fallback: DEFAULT_MAX_UNANSWERED_STATEMENTS,
	});
	return DEFAULT_MAX_UNANSWERED_STATEMENTS;
}

/** The statement was never sent, so nothing was applied. */
export class DatabaseBusyError extends Error {
	public readonly code = "DB_BUSY";

	public constructor() {
		super(
			"The database does not answer, so this statement was not sent. Wait a moment before sending it again",
		);
		this.name = "DatabaseBusyError";
	}
}

/**
 * - `answered`: the database replied, with a result or any error.
 * - `failed`: the statement did not get through: the connection failed, or a
 *   gateway reported that it could not reach the database.
 * - `unanswered`: nobody waits any more, but it may still be running.
 */
export type StatementOutcome = "answered" | "failed" | "unanswered";

/** Reports how a sent statement ended. Call it once. */
export type EndStatement = (outcome: StatementOutcome) => void;

interface Waiter {
	/**
	 * Recognizes the same query again, see `queryKey`. A second copy has none, and
	 * never tests the database.
	 */
	query?: string;
	send: () => void;
}

/** Short, because the start of a query is enough to tell them apart. */
function queryKey(sql: string): string {
	return createHash("sha1").update(sql.slice(0, 1_000)).digest("base64");
}

interface Database {
	id: string;
	/**
	 * Statements sent since the last answer, except those that failed. One that
	 * got no answer in time has the key of its query.
	 */
	unanswered: Map<EndStatement, string | undefined>;
	lastSentAt: number;
	/** In order of arrival. */
	waiting: Set<Waiter>;
	testTimer?: NodeJS.Timeout;
	refusing?: { since: number; refused: number };
}

/**
 * Holds statements back from a database that has stopped answering. Sending
 * more to it would only add to the work it has to get through.
 */
export class StatementLimit {
	private readonly databases = new Map<string, Database>();

	public constructor(private readonly maxUnanswered: number) {}

	/**
	 * Resolves when the statement may be sent. In a stall that is at the next
	 * answer, or when it is this statement's turn to test the database. It waits
	 * for as long as the caller does.
	 */
	public async open(
		databaseId: string,
		deadline: DbDeadline,
		sql = "",
	): Promise<EndStatement> {
		const database = this.database(databaseId);
		if (
			this.hasRoom(database) ||
			performance.now() - database.lastSentAt >= TEST_INTERVAL_MS
		) {
			return this.send(database, sql);
		}
		return await this.wait(database, deadline, sql);
	}

	/** For what the caller can do without: only if there is no need to wait. */
	public openNow(databaseId: string, sql = ""): EndStatement | undefined {
		const database = this.database(databaseId);
		return this.hasRoom(database) ? this.send(database, sql) : undefined;
	}

	/**
	 * For the second copy of a read whose first one is still open. It waits for
	 * an answer of the database, but is not a refused statement when none comes.
	 * Abort `stop` when it is no longer needed.
	 */
	public async openSecond(
		databaseId: string,
		deadline: DbDeadline,
		stop: AbortSignal,
		sql = "",
	): Promise<EndStatement> {
		const database = this.database(databaseId);
		return this.hasRoom(database)
			? this.send(database, sql)
			: await this.wait(database, deadline, sql, stop);
	}

	/** Totals over all databases, and the most unanswered ones of one of them. */
	public counts(): DbStatementCounts {
		const counts = { unanswered: 0, waiting: 0, mostUnanswered: 0 };
		for (const { unanswered, waiting } of this.databases.values()) {
			counts.unanswered += unanswered.size;
			counts.waiting += waiting.size;
			counts.mostUnanswered = Math.max(counts.mostUnanswered, unanswered.size);
		}
		return counts;
	}

	private database(id: string): Database {
		return (
			this.databases.get(id) ?? {
				id,
				unanswered: new Map(),
				lastSentAt: 0,
				waiting: new Set(),
			}
		);
	}

	private hasRoom({ unanswered }: Database): boolean {
		return unanswered.size < this.maxUnanswered;
	}

	private send({ id }: Database, sql: string): EndStatement {
		const end: EndStatement = (outcome) => {
			if (outcome === "unanswered") {
				const unanswered = this.databases.get(id)?.unanswered;
				if (unanswered?.has(end)) {
					unanswered.set(end, queryKey(sql));
					setTimeout(() => {
						this.settle(id, end);
					}, FORGET_UNANSWERED_MS).unref();
				}
				return;
			}
			this.settle(id, end, outcome === "answered");
		};
		const database = this.database(id);
		database.unanswered.set(end, undefined);
		database.lastSentAt = performance.now();
		this.databases.set(id, database);
		recordDbStatement("sent");
		return end;
	}

	/** Stops counting a statement, or all of them after an answer. */
	private settle(id: string, end: EndStatement, answered = false): void {
		const database = this.databases.get(id);
		if (!database) {
			return;
		}
		const { unanswered, waiting, refusing } = database;
		if (answered) {
			unanswered.clear();
			if (refusing) {
				database.refusing = undefined;
				logger.info("DB statements accepted again", {
					databaseId: id,
					refused: refusing.refused,
					durationMs: Math.round(performance.now() - refusing.since),
				});
			}
		} else {
			unanswered.delete(end);
		}
		for (const waiter of waiting) {
			if (!answered && !this.hasRoom(database)) {
				break;
			}
			waiter.send();
		}
		this.forgetIfIdle(database);
	}

	private async wait(
		database: Database,
		{ answerBy, callerSignal }: DbDeadline,
		sql: string,
		stopSecond?: AbortSignal,
	): Promise<EndStatement> {
		return await new Promise((resolve, reject) => {
			const leave = () => {
				clearTimeout(timer);
				callerSignal?.removeEventListener("abort", dropped);
				stopSecond?.removeEventListener("abort", dropped);
				database.waiting.delete(waiter);
			};
			const dropped = () => {
				leave();
				reject(new DatabaseBusyError());
				this.forgetIfIdle(database);
			};
			const waiter: Waiter = {
				query: stopSecond ? undefined : queryKey(sql),
				send: () => {
					leave();
					resolve(this.send(database, sql));
				},
			};
			const timer = setTimeout(() => {
				leave();
				reject(stopSecond ? new DatabaseBusyError() : this.refuse(database));
				this.forgetIfIdle(database);
			}, answerBy - performance.now());
			database.waiting.add(waiter);
			if (!stopSecond) {
				this.scheduleTest(database);
			}
			if (callerSignal?.aborted || stopSecond?.aborted) {
				dropped();
			} else {
				callerSignal?.addEventListener("abort", dropped);
				stopSecond?.addEventListener("abort", dropped);
			}
		});
	}

	/**
	 * A query that has not just timed out goes first, so that a few that always
	 * do cannot take every turn. Among them it is the newest, because it can wait
	 * longest for its answer: an old one could run out of time although the
	 * database is back.
	 */
	private scheduleTest(database: Database): void {
		const testable = () =>
			[...database.waiting].filter(({ query }) => query !== undefined);
		database.testTimer ??= setTimeout(
			() => {
				database.testTimer = undefined;
				if (performance.now() - database.lastSentAt >= TEST_INTERVAL_MS) {
					const timedOut = new Set(database.unanswered.values());
					const newestFirst = testable().reverse();
					const test =
						newestFirst.find(({ query }) => !timedOut.has(query)) ??
						newestFirst[0];
					test?.send();
				}
				if (testable().length > 0) {
					this.scheduleTest(database);
				}
			},
			Math.max(1, database.lastSentAt + TEST_INTERVAL_MS - performance.now()),
		).unref();
	}

	/** Logs the first refusal; the rest are counted until the next answer. */
	private refuse(database: Database): DatabaseBusyError {
		recordDbStatement("refused");
		if (!database.refusing) {
			database.refusing = { since: performance.now(), refused: 0 };
			logger.warn("DB statements refused", {
				databaseId: database.id,
				unanswered: database.unanswered.size,
				waiting: database.waiting.size,
				maxUnanswered: this.maxUnanswered,
			});
		}
		database.refusing.refused++;
		return new DatabaseBusyError();
	}

	private forgetIfIdle(database: Database): void {
		if (database.unanswered.size === 0 && database.waiting.size === 0) {
			clearTimeout(database.testTimer);
			this.databases.delete(database.id);
		}
	}
}
