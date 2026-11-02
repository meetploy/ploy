import { describe, expect, it } from "vitest";

import {
	computeBreakdown,
	computeCohort,
	computeFunnel,
	computeRetention,
	MAX_HISTORY_EVENTS,
} from "./engine.js";

import type { EventHistory, ProductEvent, QueryScope } from "./engine.js";
import type { Properties } from "./wire.js";

const scope: QueryScope = {
	organizationId: "org-a",
	projectId: "project-a",
	from: "2026-01-01T00:00:00Z",
	to: "2026-01-04T00:00:00Z",
};
function event(
	id: string,
	actorId: string,
	name: string,
	timestamp: string,
	properties?: Properties,
): ProductEvent {
	return {
		id,
		actorId,
		name,
		timestamp,
		organizationId: scope.organizationId,
		projectId: scope.projectId,
		properties,
	};
}
function history(
	events: ProductEvent[],
	to = "2026-02-01T00:00:00Z",
): EventHistory {
	return { events, from: scope.from, to, complete: true };
}
const funnel = {
	...scope,
	steps: [{ name: "Opened" }, { name: "Activated" }, { name: "Completed" }],
	conversionWindowMs: 3600000,
};
describe("exact ordered funnels", () => {
	it("uses first-step distinct actors, not visitors or final-step actors, as denominator", () => {
		const events = [
			event("1", "a", "Opened", "2026-01-01T00:00:00Z"),
			event("2", "a", "Opened", "2026-01-01T00:01:00Z"),
			event("3", "a", "Activated", "2026-01-01T00:02:00Z"),
			event("4", "a", "Completed", "2026-01-01T01:01:00Z"),
			event("5", "b", "Opened", "2026-01-01T00:00:00Z"),
			event("6", "outsider", "Completed", "2026-01-01T00:03:00Z"),
		];
		const result = computeFunnel(history(events.reverse()), funnel);
		expect(result.actors).toBe(2);
		expect(result.steps.map((step) => step.actors)).toEqual([2, 1, 1]);
		expect(result.steps[2].conversionRate).toBe(0.5);
	});
	it("counts a later repeated start that converts and excludes timestamps beyond the conversion limit", () => {
		const events = [
			event("1", "a", "Opened", "2026-01-01T00:00:00Z"),
			event("2", "a", "Opened", "2026-01-01T02:00:00Z"),
			event("3", "a", "Activated", "2026-01-01T02:30:00Z"),
			event("4", "a", "Completed", "2026-01-01T03:00:00.001Z"),
		];
		expect(
			computeFunnel(history(events), funnel).steps.map((step) => step.actors),
		).toEqual([1, 1, 0]);
	});
	it("does not chain distinct events with equal timestamps, including equal named steps", () => {
		const events = [
			event("z", "a", "Opened", "2026-01-01T00:00:00Z"),
			event("a", "a", "Activated", "2026-01-01T00:00:00Z"),
			event("b", "a", "Completed", "2026-01-01T00:00:01Z"),
		];
		expect(
			computeFunnel(history(events), funnel).steps.map((step) => step.actors),
		).toEqual([1, 0, 0]);
		expect(
			computeFunnel(history([events[0]]), {
				...funnel,
				steps: [{ name: "Opened" }, { name: "Opened" }],
			}).steps[1].actors,
		).toBe(0);
	});
	it("allows conversions after the cohort end but not starts at the exclusive end", () => {
		const events = [
			event("1", "a", "Opened", "2026-01-03T23:59:00Z"),
			event("2", "a", "Activated", "2026-01-04T00:00:00Z"),
			event("3", "a", "Completed", "2026-01-04T00:01:00Z"),
			event("4", "b", "Opened", scope.to),
		];
		expect(
			computeFunnel(history(events), funnel).steps.map((step) => step.actors),
		).toEqual([1, 1, 1]);
	});
	it("requires full historical conversion coverage rather than falsely reporting a realtime sample", () => {
		expect(() => computeFunnel(history([], scope.to), funnel)).toThrow(
			"full conversion window",
		);
		expect(() =>
			computeFunnel({ ...history([]), complete: false }, funnel),
		).toThrow("complete unsampled history");
		expect(() =>
			computeFunnel({ ...history([]), sampled: true }, funnel),
		).toThrow("complete unsampled history");
	});
});
describe("UTC calendar retention", () => {
	it("counts each actor once, uses calendar days rather than elapsed 24 hours, and marks incomplete periods null", () => {
		const events = [
			event("1", "a", "Joined", "2026-01-01T23:59:00Z"),
			event("2", "a", "Returned", "2026-01-02T00:01:00Z"),
			event("3", "a", "Returned", "2026-01-02T01:00:00Z"),
			event("4", "b", "Joined", "2026-01-01T12:00:00Z"),
		];
		const result = computeRetention(history(events, "2026-01-04T12:00:00Z"), {
			...scope,
			entry: { name: "Joined" },
			returning: { name: "Returned" },
			interval: "day",
			periods: 5,
		});
		expect(result.timezone).toBe("UTC");
		expect(result.cohorts[0].size).toBe(2);
		expect(result.cohorts[0].periods).toEqual([
			{ period: 0, actors: 0, rate: 0 },
			{ period: 1, actors: 1, rate: 0.5 },
			{ period: 2, actors: 0, rate: 0 },
			{ period: 3, actors: null, rate: null },
			{ period: 4, actors: null, rate: null },
		]);
	});
	it("uses Monday UTC week starts and ignores returns before the actor's entry", () => {
		const events = [
			event("1", "a", "Returned", "2026-01-01T01:00:00Z"),
			event("2", "a", "Joined", "2026-01-01T02:00:00Z"),
			event("3", "a", "Returned", "2026-01-05T00:00:00Z"),
		];
		const result = computeRetention(history(events), {
			...scope,
			entry: { name: "Joined" },
			returning: { name: "Returned" },
			interval: "week",
			periods: 2,
		});
		expect(result.cohorts[0].date).toBe("2025-12-29T00:00:00.000Z");
		expect(result.cohorts[0].periods.map((period) => period.actors)).toEqual([
			0, 1,
		]);
	});
	it("advances calendar months correctly over leap-day boundaries", () => {
		const query = {
			...scope,
			from: "2024-01-01T00:00:00Z",
			to: "2024-02-01T00:00:00Z",
			entry: { name: "Joined" },
			returning: { name: "Returned" },
			interval: "month" as const,
			periods: 3,
		};
		const h = {
			...history(
				[
					event("1", "a", "Joined", "2024-01-31T23:59:00Z"),
					event("2", "a", "Returned", "2024-02-29T23:59:00Z"),
					event("3", "a", "Returned", "2024-03-01T00:00:00Z"),
				],
				"2024-04-01T00:00:00Z",
			),
			from: query.from,
		};
		expect(
			computeRetention(h, query).cohorts[0].periods.map(
				(period) => period.actors,
			),
		).toEqual([0, 1, 1]);
	});
});
describe("reusable cohorts and arbitrary property dimensions", () => {
	const events = [
		event("1", "a", "artifact.saved", "2026-01-01T00:00:00Z", {
			kind: "note",
			amount: 12,
			optional: null,
		}),
		event("2", "a", "artifact.saved", "2026-01-01T01:00:00Z", {
			kind: "note",
			amount: 8,
		}),
		event("3", "b", "artifact.saved", "2026-01-01T00:00:00Z", {
			kind: "image",
			amount: 5,
		}),
		event("4", "b", "artifact.deleted", "2026-01-01T02:00:00Z"),
	];
	it("evaluates nested behavior conditions within the selected window, including zero occurrences", () => {
		const result = computeCohort(history(events), {
			...scope,
			definition: {
				op: "and",
				conditions: [
					{
						op: "event",
						event: {
							name: "artifact.saved",
							filters: [
								{ property: "kind", op: "in", value: ["note", "text"] },
							],
						},
						minCount: 2,
					},
					{
						op: "event",
						event: { name: "artifact.deleted" },
						minCount: 0,
						maxCount: 0,
					},
				],
			},
		});
		expect(result).toEqual({ actorIds: ["a"], actors: 1, exact: true });
		expect(
			computeCohort(history(events), {
				...scope,
				definition: {
					op: "or",
					conditions: [
						{ op: "event", event: { name: "artifact.deleted" } },
						{ op: "event", event: { name: "artifact.saved" }, minCount: 2 },
					],
				},
			}).actors,
		).toBe(2);
	});
	it("groups typed scalar dimensions and sums a configured numeric property without assuming revenue events", () => {
		const result = computeBreakdown(history(events), {
			...scope,
			event: { name: "artifact.saved" },
			groupBy: ["kind"],
			sumProperty: "amount",
		});
		expect(result.groups).toEqual([
			{ values: ["image"], events: 1, actors: 1, sum: 5 },
			{ values: ["note"], events: 2, actors: 1, sum: 20 },
		]);
	});
	it("distinguishes missing from null and does not expose inherited properties", () => {
		expect(
			computeBreakdown(history(events), {
				...scope,
				event: {
					name: "artifact.saved",
					filters: [{ property: "optional", op: "eq", value: null }],
				},
				groupBy: [],
			}).groups[0].events,
		).toBe(1);
		expect(
			computeBreakdown(history(events), {
				...scope,
				event: {
					name: "artifact.saved",
					filters: [{ property: "constructor", op: "exists" }],
				},
				groupBy: [],
			}).groups,
		).toEqual([]);
		expect(
			computeBreakdown(history(events), {
				...scope,
				event: {
					name: "artifact.saved",
					filters: [{ property: "amount", op: "gt", value: 8 }],
				},
				groupBy: [],
			}).groups[0].events,
		).toBe(1);
	});
});
describe("history integrity and tenant partitioning", () => {
	it("deduplicates IDs per tenant/project before computing exact counts", () => {
		const row = event("same", "a", "Opened", "2026-01-01T00:00:00Z");
		const result = computeBreakdown(
			history([
				row,
				{ ...row },
				{ ...row, organizationId: "other", actorId: "b" },
				{ ...row, projectId: "other", actorId: "c" },
			]),
			{ ...scope, event: { name: "Opened" }, groupBy: [] },
		);
		expect(result.groups).toEqual([{ values: [], events: 1, actors: 1 }]);
		expect(() =>
			computeBreakdown(history([row, { ...row, actorId: "conflict" }]), {
				...scope,
				event: { name: "Opened" },
				groupBy: [],
			}),
		).toThrow("Conflicting duplicate");
	});
	it("rejects oversized, invalid, incomplete, or unscoped history rather than silently truncating", () => {
		const query = { ...scope, event: { name: "Opened" }, groupBy: [] };
		expect(() =>
			computeBreakdown(
				{
					...history([]),
					events: Array.from({ length: MAX_HISTORY_EVENTS + 1 }, () =>
						event("1", "a", "Opened", scope.from),
					),
				},
				query,
			),
		).toThrow("event limit");
		expect(() =>
			computeBreakdown(history([]), { ...query, organizationId: "" }),
		).toThrow("scope");
		expect(() =>
			computeBreakdown({ ...history([]), from: "invalid" }, query),
		).toThrow("Invalid timestamp");
		expect(() =>
			computeBreakdown({ ...history([]), from: "2026-01-02T00:00:00Z" }, query),
		).toThrow("cover");
	});
});

describe("deterministic engine reference checks", () => {
	it("matches exhaustive strict ordered paths over repeated and tied timestamps", () => {
		let seed = 1234567;
		const next = () => {
			seed = (seed * 1664525 + 1013904223) >>> 0;
			return seed;
		};
		for (let sample = 0; sample < 200; sample++) {
			const rows = Array.from({ length: 12 }, (_, index) =>
				event(
					String(index),
					"actor",
					["Opened", "Activated", "Completed"][next() % 3],
					new Date(Date.parse(scope.from) + (next() % 20) * 1000).toISOString(),
				),
			);
			const windowMs = 5000;
			const reaches = (
				step: number,
				previous: number,
				start: number,
			): boolean =>
				rows.some((row) => {
					const at = Date.parse(row.timestamp);
					if (
						row.name !== funnel.steps[step].name ||
						at <= previous ||
						(step > 0 && at - start > windowMs)
					) {
						return false;
					}
					return step === 2 || reaches(step + 1, at, step === 0 ? at : start);
				});
			const actual = computeFunnel(history(rows), {
				...funnel,
				conversionWindowMs: windowMs,
			});
			expect(actual.steps[2].actors).toBe(reaches(0, -Infinity, 0) ? 1 : 0);
		}
	});
	it("reuses materialized cohort membership across queries without widening tenant scope", () => {
		const rows = [
			event("1", "a", "Opened", scope.from),
			event("2", "b", "Other", scope.from),
			event("3", "a", "Converted", "2026-01-01T00:01:00Z"),
			event("4", "b", "Converted", "2026-01-01T00:01:00Z"),
			{ ...event("5", "a", "Converted", scope.from), projectId: "other" },
		];
		const h = history(rows);
		const cohort = computeCohort(h, {
			...scope,
			definition: { op: "event", event: { name: "Opened" } },
		});
		expect(
			computeBreakdown(h, {
				...scope,
				actorIds: cohort.actorIds,
				event: { name: "Converted" },
				groupBy: [],
			}).groups,
		).toEqual([{ values: [], actors: 1, events: 1 }]);
		expect(
			computeBreakdown(h, {
				...scope,
				actorIds: [],
				event: { name: "Converted" },
				groupBy: [],
			}).groups,
		).toEqual([]);
	});
});

describe("explicit actor universe and numeric safety", () => {
	it("includes explicitly scoped actors with zero events in a zero-occurrence cohort", () => {
		const result = computeCohort(history([]), {
			...scope,
			actorIds: ["a"],
			definition: {
				op: "event",
				event: { name: "NeverOccurred" },
				minCount: 0,
				maxCount: 0,
			},
		});
		expect(result.actorIds).toEqual(["a"]);
	});
	it("rejects integer aggregate precision loss instead of reporting a rounded amount", () => {
		const rows = [
			event("1", "a", "Amount", scope.from, {
				amount: Number.MAX_SAFE_INTEGER,
			}),
			event("2", "b", "Amount", scope.from, { amount: 2 }),
		];
		expect(() =>
			computeBreakdown(history(rows), {
				...scope,
				event: { name: "Amount" },
				groupBy: [],
				sumProperty: "amount",
			}),
		).toThrow("safe integer");
	});
});
