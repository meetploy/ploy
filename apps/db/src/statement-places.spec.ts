import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DB_BUDGETS_MS, planDbAttempts } from "@meetploy/shared";

import {
	DatabaseBusyError,
	type StatementPlace,
	StatementPlaces,
	readStatementPlaceSettings,
} from "./statement-places.js";

import type { DbDeadline } from "./libsql.js";

const DEFAULTS = { maxOpen: 12, maxWaiting: 100, holdMs: 60_000 };

describe("readStatementPlaceSettings", () => {
	it("uses the defaults when nothing is set", () => {
		const onInvalid = vi.fn();
		expect(readStatementPlaceSettings({}, onInvalid)).toEqual(DEFAULTS);
		expect(
			readStatementPlaceSettings({ DB_MAX_OPEN_STATEMENTS: " " }, onInvalid),
		).toEqual(DEFAULTS);
		expect(onInvalid).not.toHaveBeenCalled();
	});

	it("reads each setting", () => {
		expect(
			readStatementPlaceSettings({
				DB_MAX_OPEN_STATEMENTS: "20",
				DB_MAX_WAITING_STATEMENTS: " 5 ",
				DB_UNANSWERED_STATEMENT_HOLD_MS: "1000",
			}),
		).toEqual({ maxOpen: 20, maxWaiting: 5, holdMs: 1_000 });
	});

	it.each(["0", "-1", "1.5", "12abc", "1e3", "NaN", "Infinity", "none"])(
		"falls back to the defaults for %j",
		(value) => {
			const onInvalid = vi.fn();
			expect(
				readStatementPlaceSettings(
					{
						DB_MAX_OPEN_STATEMENTS: value,
						DB_MAX_WAITING_STATEMENTS: value,
						DB_UNANSWERED_STATEMENT_HOLD_MS: value,
					},
					onInvalid,
				),
			).toEqual(DEFAULTS);
			expect(onInvalid).toHaveBeenCalledTimes(3);
		},
	);

	it("does not hold a place for more than five minutes", () => {
		expect(
			readStatementPlaceSettings({ DB_UNANSWERED_STATEMENT_HOLD_MS: "300001" })
				.holdMs,
		).toBe(DEFAULTS.holdMs);
	});

	it("switches the limit off with 'off' only", () => {
		expect(
			readStatementPlaceSettings({
				DB_MAX_OPEN_STATEMENTS: "off",
				DB_MAX_WAITING_STATEMENTS: "off",
			}),
		).toEqual({ ...DEFAULTS, maxOpen: Number.POSITIVE_INFINITY });
	});
});

describe("StatementPlaces", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	const deadline = (budgetMs: number): DbDeadline => ({
		budgetMs,
		startedAt: performance.now(),
		answerBy: performance.now() + planDbAttempts(budgetMs).answerWithinMs,
		callerLeft: () => false,
	});
	const app = () => deadline(DB_BUDGETS_MS.worker);
	const background = () => deadline(DB_BUDGETS_MS.console);

	it("hands places out in order of arrival", async () => {
		const places = new StatementPlaces({ ...DEFAULTS, maxOpen: 1 });
		const first = await places.open("db", app());
		const started: number[] = [];
		const waiting = [1, 2, 3].map(async (index) => {
			const place = await places.open("db", app());
			started.push(index);
			place.close("answered");
		});

		first.close("answered");
		await Promise.all(waiting);

		expect(started).toEqual([1, 2, 3]);
	});

	it("lets the app pass background work that has used up its share", async () => {
		const places = new StatementPlaces({ ...DEFAULTS, maxOpen: 2 });
		const running = await places.open("db", background());
		const waiting = places.open("db", background());

		await places.open("db", app());
		expect(places.counts()).toMatchObject({ open: 2, waiting: 1 });

		running.close("answered");
		await waiting;
		expect(places.counts()).toMatchObject({ open: 2, waiting: 0 });
	});

	it("gives background work a place even when there is only one", async () => {
		const places = new StatementPlaces({ ...DEFAULTS, maxOpen: 1 });
		await places.open("db", background());
		expect(places.counts().open).toBe(1);
	});

	/** Fills the database with statements that get no answer. */
	const stall = async (places: StatementPlaces, count: number) => {
		const open = await Promise.all(
			Array.from({ length: count }, async () => await places.open("db", app())),
		);
		await vi.advanceTimersByTimeAsync(9_500);
		for (const place of open) {
			place.close("unanswered");
		}
	};

	it("holds the places of unanswered statements for the hold time", async () => {
		const places = new StatementPlaces(DEFAULTS);
		await stall(places, 12);
		expect(places.counts()).toMatchObject({ open: 12, unanswered: 12 });

		await vi.advanceTimersByTimeAsync(DEFAULTS.holdMs - 1);
		expect(places.counts().open).toBe(12);
		await vi.advanceTimersByTimeAsync(1);
		expect(places.counts().open).toBe(0);
	});

	it("sends one statement at a time while nothing is answered", async () => {
		const places = new StatementPlaces(DEFAULTS);
		await stall(places, 12);

		const probe = await places.open("db", app());
		const next = places.open("db", app());
		const other = expect(places.open("db", app())).rejects.toBeInstanceOf(
			DatabaseBusyError,
		);
		expect(places.counts()).toMatchObject({ open: 13, waiting: 2 });
		await vi.advanceTimersByTimeAsync(4_000);
		probe.close("unanswered");
		await next;
		expect(places.counts()).toMatchObject({ open: 14, waiting: 1 });
		await vi.advanceTimersByTimeAsync(1_000);
		await other;
	});

	it.each([
		["a quick answer", 100, "answered", 6],
		["a slow answer", 3_000, "answered", 1],
		["a failed connection", 100, "failed", 1],
	] as const)(
		"after a stall, %s to the probe opens the right number of places",
		async (_case, afterMs, outcome, opened) => {
			const places = new StatementPlaces(DEFAULTS);
			await stall(places, 12);
			const probe = await places.open("db", app());
			for (let index = 0; index < 20; index++) {
				places.open("db", app()).catch(() => undefined);
			}
			await vi.advanceTimersByTimeAsync(afterMs);
			probe.close(outcome);

			expect(places.counts().open).toBe(12 + opened);
		},
	);

	it("lets the app and background work each send their own probe", async () => {
		const places = new StatementPlaces(DEFAULTS);
		await stall(places, 12);

		await places.open("db", background());
		await places.open("db", app());
		void places.open("db", background()).catch(() => undefined);
		void places.open("db", app()).catch(() => undefined);

		expect(places.counts()).toMatchObject({ open: 14, waiting: 2 });
	});

	it("never has more than four times its places open", async () => {
		const places = new StatementPlaces(DEFAULTS);
		for (let second = 0; second < 50; second++) {
			// Never answered, next to others that are answered at once.
			places.open("db", app()).catch(() => undefined);
			places.open("db", app()).then(
				(place) => place.close("answered"),
				() => undefined,
			);
			await vi.advanceTimersByTimeAsync(1_000);
		}
		expect(places.counts().open).toBe(48);
	});

	it("gives a spare place only to a database without signs of a stall", async () => {
		const places = new StatementPlaces(DEFAULTS);
		const spare = (own: StatementPlace) =>
			places.openSpare("db", app(), 4_500, own);
		const own = await places.open("db", app());
		await vi.advanceTimersByTimeAsync(5_000);
		const copy = spare(own);
		expect(copy).toBeDefined();

		// The copy is answered, so the first one is lost and says nothing more.
		copy?.close("answered");
		own.close("unanswered");
		const next = await places.open("db", app());
		const other = await places.open("db", app());
		await vi.advanceTimersByTimeAsync(4_000);
		expect(spare(next)).toBeDefined();

		other.close("unanswered");
		expect(spare(next)).toBeUndefined();
	});

	it("keeps databases apart and forgets the idle ones", async () => {
		const places = new StatementPlaces({
			...DEFAULTS,
			maxOpen: 1,
			maxWaiting: 1,
		});
		const open = await Promise.all(
			Array.from(
				{ length: 1_000 },
				async (_, index) => await places.open(`db_${String(index)}`, app()),
			),
		);
		expect(places.counts()).toMatchObject({ databases: 1_000, busiest: 1 });

		const waiting = places.open("db_0", app());
		await expect(places.open("db_0", app())).rejects.toThrow("not sent");
		open[1].close("unanswered");
		for (const place of open) {
			place.close("answered");
		}
		(await waiting).close("answered");
		await vi.advanceTimersByTimeAsync(DEFAULTS.holdMs);

		expect(places.counts()).toEqual({
			databases: 0,
			open: 0,
			unanswered: 0,
			waiting: 0,
			busiest: 0,
		});
	});

	it("never makes anyone wait when switched off", async () => {
		const places = new StatementPlaces({
			...DEFAULTS,
			maxOpen: Number.POSITIVE_INFINITY,
		});
		for (let index = 0; index < 500; index++) {
			await places.open("db", index % 2 ? app() : background());
		}
		expect(places.counts()).toMatchObject({ open: 500, waiting: 0 });
	});
});
