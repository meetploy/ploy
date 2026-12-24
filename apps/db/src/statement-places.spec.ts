import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DB_BUDGETS_MS } from "@meetploy/shared";

import { startDbDeadline } from "./libsql.js";
import {
	DatabaseBusyError,
	StatementPlaces,
	readStatementPlaceSettings,
} from "./statement-places.js";

const DEFAULTS = { maxOpen: 12, maxWaiting: 100, holdMs: 30_000 };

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

	const app = () => startDbDeadline(DB_BUDGETS_MS.worker);
	const background = () => startDbDeadline(DB_BUDGETS_MS.console);

	it("hands places out in order of arrival", async () => {
		const places = new StatementPlaces({ ...DEFAULTS, maxOpen: 1 });
		const first = await places.open("db", app());
		const started: number[] = [];
		const waiting = [1, 2, 3].map(async (index) => {
			const place = await places.open("db", app());
			started.push(index);
			place.close(false);
		});

		first.close(false);
		await Promise.all(waiting);

		expect(started).toEqual([1, 2, 3]);
	});

	it("lets the app pass background work that has used up its share", async () => {
		const places = new StatementPlaces({ ...DEFAULTS, maxOpen: 2 });
		const running = await places.open("db", background());
		const waiting = places.open("db", background());

		await places.open("db", app());
		expect(places.counts()).toMatchObject({ open: 2, waiting: 1 });

		running.close(false);
		await waiting;
		expect(places.counts()).toMatchObject({ open: 2, waiting: 0 });
	});

	it("gives background work a place even when there is only one", async () => {
		const places = new StatementPlaces({ ...DEFAULTS, maxOpen: 1 });
		await places.open("db", background());
		expect(places.counts().open).toBe(1);
	});

	it("holds the place of an unanswered statement for the hold time", async () => {
		const places = new StatementPlaces({ ...DEFAULTS, maxOpen: 1 });
		(await places.open("db", app())).close(true);

		await expect(places.open("db", app())).rejects.toBeInstanceOf(
			DatabaseBusyError,
		);
		// A place comes back within half of the budget now, so it is worth waiting.
		await vi.advanceTimersByTimeAsync(DEFAULTS.holdMs - 4_000);
		const next = places.open("db", app());
		expect(places.counts()).toMatchObject({ unanswered: 1, waiting: 1 });
		await vi.advanceTimersByTimeAsync(4_000);
		await next;
		expect(places.counts()).toMatchObject({ unanswered: 0, open: 1 });
	});

	it("refuses those in line once no place can come back in time", async () => {
		const places = new StatementPlaces({ ...DEFAULTS, maxOpen: 1 });
		const running = await places.open("db", app());
		const waiting = expect(places.open("db", app())).rejects.toBeInstanceOf(
			DatabaseBusyError,
		);
		running.close(true);
		await waiting;
		expect(places.counts().waiting).toBe(0);
	});

	it("gives a spare place only to a database without signs of a stall", async () => {
		const places = new StatementPlaces({ ...DEFAULTS, maxOpen: 3 });
		const own = await places.open("db", app());
		await vi.advanceTimersByTimeAsync(5_000);
		const copy = places.openSpare("db", app(), 4_500, own);
		expect(copy).toBeDefined();
		copy?.close(false);

		const other = await places.open("db", app());
		expect(places.openSpare("db", app(), 4_500, own)).toBeDefined();
		other.close(true);
		expect(places.openSpare("db", app(), 4_500, own)).toBeUndefined();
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
		open[1].close(true);
		for (const place of open) {
			place.close(false);
		}
		(await waiting).close(false);
		await vi.advanceTimersByTimeAsync(DEFAULTS.holdMs);

		expect(places.counts()).toEqual({
			databases: 0,
			open: 0,
			unanswered: 0,
			waiting: 0,
			busiest: 0,
		});
		expect(vi.getTimerCount()).toBe(0);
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
