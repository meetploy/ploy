import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DB_BUDGETS_MS, planDbAttempts } from "@meetploy/shared";

import {
	DEFAULT_MAX_UNANSWERED_STATEMENTS,
	StatementLimit,
	readMaxUnansweredStatements,
} from "./statement-limit.js";

import type { DbDeadline } from "./libsql.js";

describe("readMaxUnansweredStatements", () => {
	it("reads the number, 'off' and nothing", () => {
		const onInvalid = vi.fn();
		expect(readMaxUnansweredStatements(undefined, onInvalid)).toBe(100);
		expect(readMaxUnansweredStatements(" ", onInvalid)).toBe(100);
		expect(readMaxUnansweredStatements(" 250 ", onInvalid)).toBe(250);
		expect(readMaxUnansweredStatements("Off", onInvalid)).toBe(
			Number.POSITIVE_INFINITY,
		);
		expect(onInvalid).not.toHaveBeenCalled();
	});

	it.each(["0", "-1", "1.5", "12abc", "1e3", "NaN", "Infinity", "none"])(
		"falls back to the default for %j",
		(value) => {
			const onInvalid = vi.fn();
			expect(readMaxUnansweredStatements(value, onInvalid)).toBe(
				DEFAULT_MAX_UNANSWERED_STATEMENTS,
			);
			expect(onInvalid).toHaveBeenCalledOnce();
		},
	);
});

describe("StatementLimit", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	const deadline = (budgetMs: number = DB_BUDGETS_MS.worker): DbDeadline => ({
		budgetMs,
		startedAt: performance.now(),
		answerBy: performance.now() + planDbAttempts(budgetMs).answerWithinMs,
		callerLeft: () => false,
	});

	interface Totals {
		sent: number;
		answered: number;
		failed: number;
		slowestMs: number;
	}

	/** Runs one statement that the database needs `takesMs()` for, once sent. */
	async function statement(
		limit: StatementLimit,
		takesMs: () => number,
		totals: Totals,
		sql = "SELECT 1",
	): Promise<void> {
		const { answerBy, startedAt } = deadline();
		try {
			const end = await limit.open("db", deadline(), sql);
			totals.sent++;
			const ms = takesMs();
			const leftMs = answerBy - performance.now();
			await new Promise((resolve) => setTimeout(resolve, Math.min(ms, leftMs)));
			end(ms <= leftMs ? "answered" : "unanswered");
			if (ms > leftMs) {
				totals.failed++;
				return;
			}
			totals.answered++;
			totals.slowestMs = Math.max(
				totals.slowestMs,
				performance.now() - startedAt,
			);
		} catch {
			totals.failed++;
		}
	}

	const none = (): Totals => ({
		sent: 0,
		answered: 0,
		failed: 0,
		slowestMs: 0,
	});

	/** Calls `run` that many times a second. */
	async function repeat(perSecond: number, seconds: number, run: () => void) {
		for (let index = 0; index < perSecond * seconds; index++) {
			run();
			await vi.advanceTimersByTimeAsync(1_000 / perSecond);
		}
	}

	it.each([0.5, 1, 2])(
		"never delays a read next to %f queries a second that always time out",
		async (slowPerSecond) => {
			const limit = new StatementLimit(DEFAULT_MAX_UNANSWERED_STATEMENTS);
			const reads = none();
			let tick = 0;
			await repeat(10, 300, () => {
				if (tick++ % (10 / slowPerSecond) === 0) {
					void statement(limit, () => 300_000, none());
				}
				void statement(limit, () => 20, reads);
			});
			expect(reads).toMatchObject({ failed: 0, slowestMs: 20 });
			expect(reads.answered).toBeGreaterThan(2_990);
		},
	);

	it.each([0.5, 1, 2])(
		"answers a read that comes once a minute next to %f of them a second",
		async (slowPerSecond) => {
			const limit = new StatementLimit(DEFAULT_MAX_UNANSWERED_STATEMENTS);
			const reads = none();
			const slow = () =>
				void statement(limit, () => 900_000, none(), "SELECT slow");
			await repeat(slowPerSecond, 240, slow);
			for (let minute = 0; minute < 10; minute++) {
				void statement(limit, () => 20, reads);
				await repeat(slowPerSecond, 60, slow);
			}
			expect(reads).toMatchObject({ answered: 10, failed: 0 });
			expect(reads.slowestMs).toBeLessThanOrEqual(2_020);
		},
	);

	it.each([1_000, 3_000, 6_000, 9_000])(
		"never delays a database that needs %i ms for everything",
		async (ms) => {
			const limit = new StatementLimit(DEFAULT_MAX_UNANSWERED_STATEMENTS);
			const totals = none();
			await repeat(10, 60, () => void statement(limit, () => ms, totals));
			await vi.advanceTimersByTimeAsync(10_000);
			expect(totals).toMatchObject({
				answered: 600,
				failed: 0,
				slowestMs: ms,
			});
		},
	);

	it.each([1, 10, 30])(
		"sends a stalled database at most 250 of %i statements a second in five minutes",
		async (perSecond) => {
			const limit = new StatementLimit(DEFAULT_MAX_UNANSWERED_STATEMENTS);
			const totals = none();
			await repeat(
				perSecond,
				300,
				() => void statement(limit, () => 900_000, totals),
			);
			expect(totals.sent).toBeGreaterThan(150);
			expect(totals.sent).toBeLessThanOrEqual(250);
		},
	);

	it.each([
		[10, 20],
		[3, 2_100],
		[10, 2_500],
		[30, 3_500],
	])(
		"after a stall of 30 seconds, answers all %i statements a second of %i ms",
		async (perSecond, ms) => {
			const limit = new StatementLimit(DEFAULT_MAX_UNANSWERED_STATEMENTS);
			await repeat(10, 30, () => void statement(limit, () => 900_000, none()));
			const totals = none();
			await repeat(
				perSecond,
				30,
				() => void statement(limit, () => ms, totals),
			);
			await vi.advanceTimersByTimeAsync(10_000);
			expect(totals).toMatchObject({ answered: perSecond * 30, failed: 0 });
		},
	);

	it("tests with the newest statement, and then sends the oldest first", async () => {
		const limit = new StatementLimit(1);
		await limit.open("db", deadline());
		const sent: number[] = [];
		const waiting = [1, 2, 3].map(async (index) => {
			const end = await limit.open("db", deadline());
			sent.push(index);
			end("answered");
		});

		await vi.advanceTimersByTimeAsync(2_000);
		await Promise.all(waiting);

		expect(sent).toEqual([3, 1, 2]);
	});

	it("never tests the database with a second copy", async () => {
		const limit = new StatementLimit(1);
		const end = await limit.open("db", deadline());
		const stop = new AbortController();
		const stopped = limit.openSecond("db", deadline(), stop.signal);
		let sent = false;
		const second = limit
			.openSecond("db", deadline(), new AbortController().signal)
			.then(() => (sent = true));
		const caller = new AbortController();
		const left = limit.open("db", {
			...deadline(),
			callerSignal: caller.signal,
		});
		stop.abort();
		await expect(stopped).rejects.toThrow("not sent");
		caller.abort();
		await expect(left).rejects.toThrow("not sent");

		const timers = vi.spyOn(globalThis, "setTimeout");
		await vi.advanceTimersByTimeAsync(9_000);
		expect(sent).toBe(false);
		expect(timers.mock.calls.length).toBeLessThan(5);
		timers.mockRestore();

		end("answered");
		await second;
		expect(sent).toBe(true);
	});

	it("does not wait for what is optional", async () => {
		const limit = new StatementLimit(1);
		const end = limit.openNow("db");
		await vi.advanceTimersByTimeAsync(5_000);
		expect(limit.openNow("db")).toBeUndefined();
		end?.("answered");
		expect(limit.openNow("db")).toBeDefined();
	});

	it("makes room when a statement failed, or after five minutes", async () => {
		const limit = new StatementLimit(2);
		const first = await limit.open("db", deadline());
		const second = await limit.open("db", deadline());
		const waiting = limit.open("db", deadline());
		expect(limit.counts()).toEqual({
			unanswered: 2,
			waiting: 1,
			mostUnanswered: 2,
		});

		first("failed");
		(await waiting)("unanswered");
		second("unanswered");
		await vi.advanceTimersByTimeAsync(299_000);
		expect(limit.counts().unanswered).toBe(2);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(limit.counts().unanswered).toBe(0);
	});

	it("keeps databases apart and forgets the idle ones", async () => {
		const limit = new StatementLimit(1);
		const ends = await Promise.all(
			Array.from(
				{ length: 1_000 },
				async (_, index) => await limit.open(`db_${String(index)}`, deadline()),
			),
		);
		expect(limit.counts()).toMatchObject({ unanswered: 1_000, waiting: 0 });
		const refused = expect(limit.open("db_0", deadline(1_000))).rejects.toThrow(
			"not sent",
		);
		await vi.advanceTimersByTimeAsync(1_000);
		await refused;

		for (const [index, end] of ends.entries()) {
			end((["answered", "failed", "unanswered"] as const)[index % 3]);
		}
		await vi.advanceTimersByTimeAsync(300_000);

		expect(limit.counts()).toMatchObject({ unanswered: 0, waiting: 0 });
		expect(limit["databases"].size).toBe(0);
	});

	it("never makes anyone wait when switched off", async () => {
		const limit = new StatementLimit(Number.POSITIVE_INFINITY);
		for (let index = 0; index < 500; index++) {
			await limit.open("db", deadline());
		}
		expect(limit.counts()).toMatchObject({ unanswered: 500, waiting: 0 });
	});
});
