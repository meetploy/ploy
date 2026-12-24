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
 * answer, because the database may still be working on it. Three times what a
 * worker waits, so that few statements outlast it. It is also the longest a database that is healthy again can be locked
 * out by places that nobody uses any more.
 */
export const DEFAULT_UNANSWERED_HOLD_MS = 30_000;
const MAX_UNANSWERED_HOLD_MS = 300_000;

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
	 * hold time when the database may still be working on it.
	 */
	close: (mayStillRun: boolean) => void;
}

interface OpenStatement extends StatementPlace {
	background: boolean;
	since: number;
	/** Set once nobody waits for the answer any more. */
	heldUntil?: number;
}

interface Waiter {
	background: boolean;
	startBy: number;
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
function backgroundShare(total: number): number {
	return Math.max(1, Math.floor(total / 2));
}

/**
 * Deployments, the dashboard and other callers that wait longer than a worker
 * does. They share the places with the app but get at most half of them.
 */
function isBackground(deadline: DbDeadline): boolean {
	return deadline.optional === true || deadline.budgetMs > DB_BUDGETS_MS.worker;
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
			(background &&
				countBackground(database.waiting) >= backgroundShare(maxWaiting)) ||
			this.isLockedUntil(database, startBy)
		) {
			throw this.refuse(database);
		}
		return await this.wait(database, background, startBy, deadline);
	}

	/**
	 * A place for something the database can do without, such as the second copy
	 * of a silent read: only if one is free right now, nobody waits, and the
	 * database shows no other sign of a stall. That is a statement it did not
	 * answer in time, or one that has been silent for `silentMs`.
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
		const stalls = [...database.open].some(
			(statement) =>
				statement !== own &&
				(statement.heldUntil !== undefined || statement.since <= silentSince),
		);
		return stalls ||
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
		for (const { heldUntil } of open) {
			unanswered += heldUntil === undefined ? 0 : 1;
		}
		return unanswered;
	}

	private hasPlace({ open }: Database, background: boolean): boolean {
		const { maxOpen } = this.settings;
		return (
			open.size < maxOpen &&
			(!background ||
				maxOpen === Number.POSITIVE_INFINITY ||
				countBackground(open) < backgroundShare(maxOpen))
		);
	}

	private take(database: Database, background: boolean): StatementPlace {
		const statement: OpenStatement = {
			background,
			since: performance.now(),
			close: (mayStillRun) => {
				if (!database.open.has(statement) || statement.heldUntil) {
					return;
				}
				if (!mayStillRun) {
					this.free(database, statement);
					return;
				}
				const { holdMs } = this.settings;
				statement.heldUntil = performance.now() + holdMs;
				setTimeout(() => this.free(database, statement), holdMs).unref();
				this.refuseHopeless(database);
			},
		};
		database.open.add(statement);
		this.databases.set(database.id, database);
		recordDbStatement("sent");
		return statement;
	}

	private free(database: Database, statement: OpenStatement): void {
		database.open.delete(statement);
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
				startBy,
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

	/**
	 * Whether every place is held by a statement nobody waits for any more, and
	 * none of them comes back before `startBy`.
	 */
	private isLockedUntil({ open }: Database, startBy: number): boolean {
		for (const { heldUntil } of open) {
			if (heldUntil === undefined || heldUntil <= startBy) {
				return false;
			}
		}
		return true;
	}

	private refuseHopeless(database: Database): void {
		for (const waiter of [...database.waiting]) {
			if (this.isLockedUntil(database, waiter.startBy)) {
				waiter.refuse();
			}
		}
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
			if (quietMs < RECOVERED_AFTER_MS || !this.hasPlace(database, false)) {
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
