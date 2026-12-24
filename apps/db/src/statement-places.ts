import {
	type DbStatementCounts,
	recordDbStatement,
	recordDbStatementWait,
} from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import { DB_BUDGETS_MS } from "@meetploy/shared";

import type { DbDeadline } from "./libsql.js";

/**
 * How many statements this process keeps open per database. Sending more to a
 * database that is already behind only makes each of them slower. Every
 * `ploy-db` replica counts its own statements, so a database sees up to this
 * many from each.
 *
 * 12 keeps up with 400 statements per second at 20 ms each, or 100 at 100 ms,
 * as well as no limit does. Half of it does not.
 */
export const DEFAULT_MAX_OPEN_STATEMENTS = 12;

/**
 * How many statements may wait for a place, per database. 12 places empty a
 * line of 100 within a worker's 10 s budget even at one second per statement;
 * whoever stands further back would run out of time anyway.
 */
export const DEFAULT_MAX_WAITING_STATEMENTS = 100;

/**
 * How long a statement keeps its place after this side stopped waiting for its
 * answer, because the database may still be working on it. A database that
 * answers again does not have to wait for this: see `QUICK_ANSWER_MS`.
 */
export const DEFAULT_UNANSWERED_HOLD_MS = 60_000;
const MAX_UNANSWERED_HOLD_MS = 300_000;

/**
 * An answer within this time shows that the database works. Every statement it
 * has left open for longer is then slow by itself, and all of those together
 * count for at most half of the places. Without quick answers each of them
 * counts in full, so a stalled or overloaded database gets no more than its
 * limit.
 */
const QUICK_ANSWER_MS = 2_000;

/**
 * The most statements that may be open, slow ones included, as a multiple of
 * the places.
 */
const MAX_OPEN_FACTOR = 4;

/** A database counts as recovered after this long without a refusal. */
const RECOVERED_AFTER_MS = 10_000;

export interface StatementPlaceSettings {
	/** `Infinity` when the limit is switched off. */
	maxOpen: number;
	maxWaiting: number;
	holdMs: number;
}

export function readStatementPlaceSettings(
	env: Record<string, string | undefined>,
	onInvalid?: (invalid: {
		envVar: string;
		value: string;
		fallback: number;
	}) => void,
): StatementPlaceSettings {
	const positiveInteger = (
		envVar: string,
		fallback: number,
		max = Number.MAX_SAFE_INTEGER,
	): number => {
		const value = env[envVar]?.trim();
		if (!value) {
			return fallback;
		}
		const parsed = /^\d+$/.test(value) ? Number(value) : 0;
		if (parsed > 0 && parsed <= max) {
			return parsed;
		}
		onInvalid?.({ envVar, value, fallback });
		return fallback;
	};
	return {
		maxOpen:
			env.DB_MAX_OPEN_STATEMENTS?.trim().toLowerCase() === "off"
				? Number.POSITIVE_INFINITY
				: positiveInteger(
						"DB_MAX_OPEN_STATEMENTS",
						DEFAULT_MAX_OPEN_STATEMENTS,
					),
		maxWaiting: positiveInteger(
			"DB_MAX_WAITING_STATEMENTS",
			DEFAULT_MAX_WAITING_STATEMENTS,
		),
		holdMs: positiveInteger(
			"DB_UNANSWERED_STATEMENT_HOLD_MS",
			DEFAULT_UNANSWERED_HOLD_MS,
			MAX_UNANSWERED_HOLD_MS,
		),
	};
}

/** The statement got no place, so it was not sent and nothing was applied. */
export class DatabaseBusyError extends Error {
	public readonly code = "DB_BUSY";

	public constructor() {
		super(
			"The database is busy, so this statement was not sent. Wait a moment before sending it again",
		);
		this.name = "DatabaseBusyError";
	}
}

/** One open statement. */
export interface StatementPlace {
	/**
	 * Gives the place back: at once when the statement is over, or after the
	 * hold time when it is `unanswered` and the database may still be working on
	 * it.
	 */
	close: (outcome: StatementOutcome) => void;
}

export type StatementOutcome = "answered" | "failed" | "unanswered";

interface OpenStatement extends StatementPlace {
	background: boolean;
	since: number;
	/** Nobody waits for the answer any more. */
	held: boolean;
	/** The database answered others quickly while it left this one open. */
	slow: boolean;
}

interface Waiter {
	background: boolean;
	start: () => void;
	refuse: () => void;
}

interface Database {
	id: string;
	open: Set<OpenStatement>;
	/** In order of arrival. */
	waiting: Waiter[];
	refusing?: { since: number; lastAt: number; refused: number };
}

/** The part of the places and of the line that background work may take. */
function half(total: number): number {
	return Math.max(1, Math.floor(total / 2));
}

/**
 * Deployments, the dashboard and other callers that wait longer than a worker
 * does. They share the places with the app but get at most half of them.
 */
function isBackground(deadline: DbDeadline): boolean {
	return deadline.optional === true || deadline.budgetMs > DB_BUDGETS_MS.worker;
}

/** Whether these statements leave one of the places free. */
function hasRoom(statements: OpenStatement[], places: number): boolean {
	const slow = statements.filter((statement) => statement.slow).length;
	return (
		statements.length < places * MAX_OPEN_FACTOR &&
		statements.length - slow + Math.min(slow, half(places)) < places
	);
}

/**
 * Whether one more statement may find out if the database answers again: only
 * while nobody waits for the answer to another one.
 */
function mayProbe(
	statements: OpenStatement[],
	places: number,
	own = statements,
): boolean {
	return (
		statements.length < places * MAX_OPEN_FACTOR &&
		own.every(({ held }) => held)
	);
}

function countBackground(entries: Iterable<{ background: boolean }>): number {
	let background = 0;
	for (const entry of entries) {
		background += entry.background ? 1 : 0;
	}
	return background;
}

/**
 * The places of every database, each with a line of its own. A database is
 * forgotten once it has no open or waiting statement and is not refusing any.
 */
export class StatementPlaces {
	private readonly databases = new Map<string, Database>();

	public constructor(private readonly settings: StatementPlaceSettings) {}

	/**
	 * Takes a place, waiting in line if there is none. Waiting uses up at most
	 * half of the time the request has left, so a statement that starts still
	 * has a fair chance to be answered.
	 */
	public async open(
		databaseId: string,
		deadline: DbDeadline,
	): Promise<StatementPlace> {
		const background = isBackground(deadline);
		const database = this.databases.get(databaseId) ?? {
			id: databaseId,
			open: new Set(),
			waiting: [],
		};
		if (this.hasPlace(database, background)) {
			return this.take(database, background);
		}

		const now = performance.now();
		const startBy = now + Math.max(0, deadline.answerBy - now) / 2;
		const { maxWaiting } = this.settings;
		if (
			database.waiting.length >= maxWaiting ||
			(background && countBackground(database.waiting) >= half(maxWaiting))
		) {
			throw this.refuse(database);
		}
		return await this.wait(database, background, startBy, deadline);
	}

	/**
	 * A place for something the database can do without, such as the second copy
	 * of a silent read: only if one is free right now, nobody waits, and the
	 * database shows no other sign of trouble. That is a statement it did not
	 * answer in time or for `silentMs`, unless it is known to be slow by itself,
	 * or half of the places taken by slow ones.
	 */
	public openSpare(
		databaseId: string,
		deadline: DbDeadline,
		silentMs: number,
		own?: StatementPlace,
	): StatementPlace | undefined {
		const background = isBackground(deadline);
		const database = this.databases.get(databaseId) ?? {
			id: databaseId,
			open: new Set(),
			waiting: [],
		};
		const silentSince = performance.now() - silentMs;
		const open = [...database.open];
		const stalls = open.some(
			(statement) =>
				statement !== own &&
				!statement.slow &&
				(statement.held || statement.since <= silentSince),
		);
		return stalls ||
			open.filter(({ slow }) => slow).length >= half(this.settings.maxOpen) ||
			database.waiting.length > 0 ||
			!this.hasPlace(database, background)
			? undefined
			: this.take(database, background);
	}

	/** Totals over all databases, and the most places one of them has open. */
	public counts(): DbStatementCounts {
		const counts = {
			databases: this.databases.size,
			open: 0,
			unanswered: 0,
			waiting: 0,
			busiest: 0,
		};
		for (const { open, waiting } of this.databases.values()) {
			counts.open += open.size;
			counts.waiting += waiting.length;
			counts.busiest = Math.max(counts.busiest, open.size);
			counts.unanswered += this.unanswered(open);
		}
		return counts;
	}

	private unanswered(open: Set<OpenStatement>): number {
		let unanswered = 0;
		for (const { held } of open) {
			unanswered += held ? 1 : 0;
		}
		return unanswered;
	}

	private hasPlace(database: Database, background: boolean): boolean {
		const { maxOpen } = this.settings;
		if (maxOpen === Number.POSITIVE_INFINITY) {
			return true;
		}
		const open = [...database.open];
		const own = open.filter((statement) => statement.background === background);
		if (!background) {
			return hasRoom(open, maxOpen) || mayProbe(open, maxOpen, own);
		}
		const share = half(maxOpen);
		return (
			(hasRoom(open, maxOpen) || mayProbe(open, maxOpen)) &&
			(hasRoom(own, share) || mayProbe(own, share))
		);
	}

	private take(database: Database, background: boolean): StatementPlace {
		const since = performance.now();
		const statement: OpenStatement = {
			background,
			since,
			held: false,
			slow: false,
			close: (outcome) => {
				if (!database.open.has(statement) || statement.held) {
					return;
				}
				if (outcome === "unanswered") {
					statement.held = true;
					setTimeout(() => {
						database.open.delete(statement);
						this.startWaiting(database);
					}, this.settings.holdMs).unref();
				} else {
					database.open.delete(statement);
				}
				const quickSince = performance.now() - QUICK_ANSWER_MS;
				if (outcome === "answered" && since > quickSince) {
					for (const other of database.open) {
						other.slow ||= other.since <= quickSince;
					}
				}
				this.startWaiting(database);
			},
		};
		database.open.add(statement);
		this.databases.set(database.id, database);
		recordDbStatement("sent");
		return statement;
	}

	private startWaiting(database: Database): void {
		for (const waiter of [...database.waiting]) {
			if (this.hasPlace(database, waiter.background)) {
				waiter.start();
			}
		}
		this.forgetIfIdle(database);
	}

	private async wait(
		database: Database,
		background: boolean,
		startBy: number,
		{ callerSignal }: DbDeadline,
	): Promise<StatementPlace> {
		const since = performance.now();
		return await new Promise<StatementPlace>((resolve, reject) => {
			const leave = () => {
				clearTimeout(timer);
				callerSignal?.removeEventListener("abort", callerLeft);
				database.waiting.splice(database.waiting.indexOf(waiter), 1);
				recordDbStatementWait(performance.now() - since);
			};
			const callerLeft = () => {
				leave();
				recordDbStatement("abandoned");
				reject(new DatabaseBusyError());
			};
			const waiter: Waiter = {
				background,
				start: () => {
					leave();
					resolve(this.take(database, background));
				},
				refuse: () => {
					leave();
					reject(this.refuse(database));
				},
			};
			const timer = setTimeout(waiter.refuse, startBy - since);
			database.waiting.push(waiter);
			if (callerSignal?.aborted) {
				callerLeft();
			} else {
				callerSignal?.addEventListener("abort", callerLeft);
			}
		});
	}

	/** Logs the first refusal; the rest are counted until the database recovers. */
	private refuse(database: Database): DatabaseBusyError {
		recordDbStatement("refused");
		const now = performance.now();
		if (!database.refusing) {
			database.refusing = { since: now, lastAt: now, refused: 0 };
			logger.warn("DB statements refused", {
				databaseId: database.id,
				open: database.open.size,
				unanswered: this.unanswered(database.open),
				waiting: database.waiting.length,
				maxOpen: this.settings.maxOpen,
				maxWaiting: this.settings.maxWaiting,
			});
			this.watchRecovery(database, database.refusing);
		}
		database.refusing.refused++;
		database.refusing.lastAt = now;
		return new DatabaseBusyError();
	}

	private watchRecovery(
		database: Database,
		refusing: NonNullable<Database["refusing"]>,
		checkInMs = RECOVERED_AFTER_MS,
	): void {
		setTimeout(() => {
			const quietMs = performance.now() - refusing.lastAt;
			if (
				quietMs < RECOVERED_AFTER_MS ||
				!hasRoom([...database.open], this.settings.maxOpen)
			) {
				this.watchRecovery(
					database,
					refusing,
					Math.max(1_000, RECOVERED_AFTER_MS - quietMs),
				);
				return;
			}
			database.refusing = undefined;
			logger.info("DB statements accepted again", {
				databaseId: database.id,
				refused: refusing.refused,
				durationMs: Math.round(refusing.lastAt - refusing.since),
				open: database.open.size,
				unanswered: this.unanswered(database.open),
				waiting: database.waiting.length,
			});
			this.forgetIfIdle(database);
		}, checkInMs).unref();
	}

	private forgetIfIdle(database: Database): void {
		if (
			database.open.size === 0 &&
			database.waiting.length === 0 &&
			!database.refusing
		) {
			this.databases.delete(database.id);
		}
	}
}
