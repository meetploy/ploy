import type { Properties, PropertyValue } from "./wire.js";

export const MAX_HISTORY_EVENTS = 100000;
export interface ProductEvent {
	id: string;
	organizationId: string;
	projectId: string;
	actorId: string;
	name: string;
	timestamp: string;
	properties?: Properties;
}
export interface EventHistory {
	events: readonly ProductEvent[];
	from: string;
	to: string;
	complete: boolean;
	sampled?: boolean;
}
export interface QueryScope {
	organizationId: string;
	projectId: string;
	from: string;
	to: string;
	actorIds?: readonly string[];
}
export interface PropertyFilter {
	property: string;
	op: "eq" | "neq" | "in" | "exists" | "gt" | "gte" | "lt" | "lte";
	value?: PropertyValue | PropertyValue[];
}
export interface EventSelector {
	name: string;
	filters?: PropertyFilter[];
}
export interface FunnelQuery extends QueryScope {
	steps: EventSelector[];
	conversionWindowMs: number;
}
export interface FunnelResult {
	actors: number;
	steps: { name: string; actors: number; conversionRate: number }[];
	window: { from: string; to: string };
	exact: true;
}
export type RetentionInterval = "day" | "week" | "month";
export interface RetentionQuery extends QueryScope {
	entry: EventSelector;
	returning: EventSelector;
	interval: RetentionInterval;
	periods: number;
}
export interface RetentionResult {
	timezone: "UTC";
	interval: RetentionInterval;
	cohorts: {
		date: string;
		size: number;
		periods: { period: number; actors: number | null; rate: number | null }[];
	}[];
	exact: true;
}
export type CohortDefinition =
	| { op: "event"; event: EventSelector; minCount?: number; maxCount?: number }
	| { op: "and" | "or"; conditions: CohortDefinition[] };
export interface CohortQuery extends QueryScope {
	definition: CohortDefinition;
}
export interface BreakdownQuery extends QueryScope {
	event: EventSelector;
	groupBy: string[];
	sumProperty?: string;
}
export interface BreakdownResult {
	groups: {
		values: PropertyValue[];
		events: number;
		actors: number;
		sum?: number;
	}[];
	exact: true;
}
interface TimedEvent {
	event: ProductEvent;
	time: number;
}
interface Prepared {
	events: TimedEvent[];
	from: number;
	to: number;
	historyTo: number;
}
function time(value: string): number {
	const n = Date.parse(value);
	if (!Number.isFinite(n)) {
		throw new Error("Invalid timestamp");
	}
	return n;
}
function prepare(history: EventHistory, query: QueryScope): Prepared {
	if (!query.organizationId || !query.projectId) {
		throw new Error("Organization and project scope are required");
	}
	if (!history.complete || history.sampled) {
		throw new Error(
			"Exact queries require complete unsampled history, not realtime or sampled rows",
		);
	}
	if (history.events.length > MAX_HISTORY_EVENTS) {
		throw new Error("Exact history event limit exceeded; narrow the query");
	}
	const from = time(query.from);
	const to = time(query.to);
	const historyFrom = time(history.from);
	const historyTo = time(history.to);
	if (from >= to || historyFrom > from || historyTo < to) {
		throw new Error("History must cover the nonempty half-open query window");
	}
	if (query.actorIds && query.actorIds.length > MAX_HISTORY_EVENTS) {
		throw new Error("Cohort membership limit exceeded");
	}
	if (
		query.actorIds?.some((actorId) => typeof actorId !== "string" || !actorId)
	) {
		throw new Error(
			"Explicit actor universe requires nonempty scoped actor IDs",
		);
	}
	const allowedActors = query.actorIds ? new Set(query.actorIds) : undefined;
	const seen = new Map<string, string>();
	const events: TimedEvent[] = [];
	for (const event of history.events) {
		if (
			event.organizationId !== query.organizationId ||
			event.projectId !== query.projectId ||
			(allowedActors && !allowedActors.has(event.actorId))
		) {
			continue;
		}
		const timestamp = time(event.timestamp);
		if (timestamp < historyFrom || timestamp >= historyTo) {
			continue;
		}
		if (!event.actorId || !event.id) {
			throw new Error("Stored event ID and actor ID are required");
		}
		const signature = JSON.stringify([
			event.actorId,
			event.name,
			timestamp,
			Object.entries(event.properties ?? {}).sort(([a], [b]) =>
				compareText(a, b),
			),
		]);
		const previous = seen.get(event.id);
		if (previous !== undefined) {
			if (previous !== signature) {
				throw new Error("Conflicting duplicate stored event ID");
			}
			continue;
		}
		seen.set(event.id, signature);
		events.push({ event, time: timestamp });
	}
	events.sort((a, b) => a.time - b.time || compareText(a.event.id, b.event.id));
	return { events, from, to, historyTo };
}
function property(event: ProductEvent, key: string): PropertyValue | undefined {
	return Object.hasOwn(event.properties ?? {}, key)
		? event.properties?.[key]
		: undefined;
}
function matchesFilter(event: ProductEvent, filter: PropertyFilter): boolean {
	const actual = property(event, filter.property);
	const expected = filter.value;
	switch (filter.op) {
		case "exists":
			return (actual !== undefined) === (expected !== false);
		case "eq":
			return actual !== undefined && actual === expected;
		case "neq":
			return actual !== undefined && actual !== expected;
		case "in":
			return (
				Array.isArray(expected) &&
				actual !== undefined &&
				expected.includes(actual)
			);
		case "gt":
			return (
				typeof actual === "number" &&
				typeof expected === "number" &&
				actual > expected
			);
		case "gte":
			return (
				typeof actual === "number" &&
				typeof expected === "number" &&
				actual >= expected
			);
		case "lt":
			return (
				typeof actual === "number" &&
				typeof expected === "number" &&
				actual < expected
			);
		case "lte":
			return (
				typeof actual === "number" &&
				typeof expected === "number" &&
				actual <= expected
			);
	}
}
function validateSelector(selector: EventSelector): void {
	if (!selector.name || (selector.filters?.length ?? 0) > 20) {
		throw new Error("Invalid event selector");
	}
	for (const filter of selector.filters ?? []) {
		if (
			!filter.property ||
			!["eq", "neq", "in", "exists", "gt", "gte", "lt", "lte"].includes(
				filter.op,
			)
		) {
			throw new Error("Invalid property filter");
		}
		if (
			filter.op === "in" &&
			(!Array.isArray(filter.value) || filter.value.length > 100)
		) {
			throw new Error("in filter requires at most 100 scalar values");
		}
		if (filter.op !== "in" && Array.isArray(filter.value)) {
			throw new Error("Scalar filter value required");
		}
	}
}
function matches(event: ProductEvent, selector: EventSelector): boolean {
	return (
		event.name === selector.name &&
		(selector.filters ?? []).every((filter) => matchesFilter(event, filter))
	);
}
function actors(events: TimedEvent[]): Map<string, TimedEvent[]> {
	const result = new Map<string, TimedEvent[]>();
	for (const event of events) {
		const entries = result.get(event.event.actorId) ?? [];
		entries.push(event);
		result.set(event.event.actorId, entries);
	}
	return result;
}
export function computeFunnel(
	history: EventHistory,
	query: FunnelQuery,
): FunnelResult {
	if (!query.steps.length || query.steps.length > 20) {
		throw new Error("Funnels require 1 to 20 steps");
	}
	query.steps.forEach(validateSelector);
	if (
		!Number.isSafeInteger(query.conversionWindowMs) ||
		query.conversionWindowMs <= 0 ||
		query.conversionWindowMs > 366 * 86400000
	) {
		throw new Error("Invalid conversion window");
	}
	const prepared = prepare(history, query);
	if (prepared.historyTo < prepared.to + query.conversionWindowMs) {
		throw new Error(
			"History must cover the full conversion window after the cohort end",
		);
	}
	const counts = query.steps.map(() => 0);
	for (const entries of actors(prepared.events).values()) {
		let reached = 0;
		const latestStarts: (number | undefined)[] = query.steps.map(
			() => undefined,
		);
		for (let index = 0; index < entries.length; ) {
			const timestamp = entries[index].time;
			let end = index + 1;
			while (end < entries.length && entries[end].time === timestamp) {
				end++;
			}
			const updates = [...latestStarts];
			for (let i = index; i < end; i++) {
				const entry = entries[i];
				for (let step = query.steps.length - 1; step >= 0; step--) {
					if (!matches(entry.event, query.steps[step])) {
						continue;
					}
					if (step === 0) {
						if (timestamp >= prepared.from && timestamp < prepared.to) {
							updates[0] = timestamp;
							reached = Math.max(reached, 1);
						}
					} else {
						const start = latestStarts[step - 1];
						if (
							start !== undefined &&
							timestamp - start <= query.conversionWindowMs
						) {
							updates[step] = Math.max(updates[step] ?? -Infinity, start);
							reached = Math.max(reached, step + 1);
						}
					}
				}
			}
			for (let step = 0; step < updates.length; step++) {
				latestStarts[step] = updates[step];
			}
			index = end;
		}
		for (let step = 0; step < reached; step++) {
			counts[step]++;
		}
	}
	return {
		actors: counts[0],
		steps: query.steps.map((step, index) => ({
			name: step.name,
			actors: counts[index],
			conversionRate: counts[0] ? counts[index] / counts[0] : 0,
		})),
		window: { from: query.from, to: query.to },
		exact: true,
	};
}
function bucket(timestamp: number, interval: RetentionInterval): number {
	const date = new Date(timestamp);
	date.setUTCHours(0, 0, 0, 0);
	if (interval === "month") {
		date.setUTCDate(1);
	}
	if (interval === "week") {
		date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
	}
	return date.getTime();
}
function advance(
	timestamp: number,
	interval: RetentionInterval,
	count: number,
): number {
	const date = new Date(timestamp);
	if (interval === "month") {
		date.setUTCMonth(date.getUTCMonth() + count);
	} else {
		date.setUTCDate(date.getUTCDate() + count * (interval === "week" ? 7 : 1));
	}
	return date.getTime();
}
export function computeRetention(
	history: EventHistory,
	query: RetentionQuery,
): RetentionResult {
	validateSelector(query.entry);
	validateSelector(query.returning);
	if (
		!["day", "week", "month"].includes(query.interval) ||
		!Number.isInteger(query.periods) ||
		query.periods < 1 ||
		query.periods > 120
	) {
		throw new Error("Invalid UTC retention interval or period count");
	}
	const prepared = prepare(history, query);
	const cohorts = new Map<
		number,
		{ actorId: string; entered: number; events: TimedEvent[] }[]
	>();
	for (const [actorId, events] of actors(prepared.events)) {
		const entry = events.find(
			(row) =>
				row.time >= prepared.from &&
				row.time < prepared.to &&
				matches(row.event, query.entry),
		);
		if (!entry) {
			continue;
		}
		const date = bucket(entry.time, query.interval);
		const members = cohorts.get(date) ?? [];
		members.push({ actorId, entered: entry.time, events });
		cohorts.set(date, members);
	}
	return {
		timezone: "UTC",
		interval: query.interval,
		exact: true,
		cohorts: [...cohorts]
			.sort(([a], [b]) => a - b)
			.map(([date, members]) => ({
				date: new Date(date).toISOString(),
				size: members.length,
				periods: Array.from({ length: query.periods }, (_, period) => {
					const from = advance(date, query.interval, period);
					const to = advance(date, query.interval, period + 1);
					if (to > prepared.historyTo) {
						return { period, actors: null, rate: null };
					}
					const count = members.filter((member) =>
						member.events.some(
							(row) =>
								row.time >= member.entered &&
								row.time >= from &&
								row.time < to &&
								matches(row.event, query.returning),
						),
					).length;
					return { period, actors: count, rate: count / members.length };
				}),
			})),
	};
}
function validateDefinition(
	definition: CohortDefinition,
	depth = 0,
	budget = { nodes: 0 },
): void {
	if (depth > 8 || ++budget.nodes > 64) {
		throw new Error("Cohort definition complexity limit exceeded");
	}
	if (definition.op === "event") {
		validateSelector(definition.event);
		const min = definition.minCount ?? 1;
		const max = definition.maxCount ?? MAX_HISTORY_EVENTS;
		if (
			!Number.isInteger(min) ||
			!Number.isInteger(max) ||
			min < 0 ||
			max < min ||
			max > MAX_HISTORY_EVENTS
		) {
			throw new Error("Invalid cohort event counts");
		}
	} else {
		if (
			!["and", "or"].includes(definition.op) ||
			!definition.conditions.length
		) {
			throw new Error("Cohort conditions must be nonempty");
		}
		for (const child of definition.conditions) {
			validateDefinition(child, depth + 1, budget);
		}
	}
}
function matchesDefinition(
	events: TimedEvent[],
	definition: CohortDefinition,
): boolean {
	if (definition.op === "and") {
		return definition.conditions.every((child) =>
			matchesDefinition(events, child),
		);
	}
	if (definition.op === "or") {
		return definition.conditions.some((child) =>
			matchesDefinition(events, child),
		);
	}
	if (definition.op === "event") {
		const count = events.filter((row) =>
			matches(row.event, definition.event),
		).length;
		return (
			count >= (definition.minCount ?? 1) &&
			count <= (definition.maxCount ?? MAX_HISTORY_EVENTS)
		);
	}
	return false;
}
export function computeCohort(
	history: EventHistory,
	query: CohortQuery,
): { actorIds: string[]; actors: number; exact: true } {
	validateDefinition(query.definition);
	const prepared = prepare(history, query);
	const candidates = actors(
		prepared.events.filter(
			(row) => row.time >= prepared.from && row.time < prepared.to,
		),
	);
	for (const actorId of query.actorIds ?? []) {
		if (!candidates.has(actorId)) {
			candidates.set(actorId, []);
		}
	}
	const members = [...candidates]
		.filter(([, events]) => matchesDefinition(events, query.definition))
		.map(([actorId]) => actorId)
		.sort();
	return { actorIds: members, actors: members.length, exact: true };
}
export function computeBreakdown(
	history: EventHistory,
	query: BreakdownQuery,
): BreakdownResult {
	validateSelector(query.event);
	if (query.groupBy.length > 3 || query.groupBy.some((key) => !key)) {
		throw new Error("At most 3 nonempty grouping properties are allowed");
	}
	const prepared = prepare(history, query);
	const groups = new Map<
		string,
		{
			values: PropertyValue[];
			events: number;
			actors: Set<string>;
			sum: number;
		}
	>();
	for (const row of prepared.events) {
		if (
			row.time < prepared.from ||
			row.time >= prepared.to ||
			!matches(row.event, query.event)
		) {
			continue;
		}
		const values = query.groupBy.map((key) => property(row.event, key) ?? null);
		const key = JSON.stringify(values);
		const group = groups.get(key) ?? {
			values,
			events: 0,
			actors: new Set<string>(),
			sum: 0,
		};
		group.events++;
		group.actors.add(row.event.actorId);
		if (query.sumProperty) {
			const amount = property(row.event, query.sumProperty);
			if (typeof amount === "number" && Number.isFinite(amount)) {
				if (Number.isInteger(amount) && !Number.isSafeInteger(amount)) {
					throw new Error("Numeric aggregate exceeds safe integer precision");
				}
				group.sum += amount;
			}
			if (Number.isInteger(group.sum) && !Number.isSafeInteger(group.sum)) {
				throw new Error("Numeric aggregate exceeds safe integer precision");
			}
			if (!Number.isFinite(group.sum)) {
				throw new Error("Numeric aggregate overflow");
			}
		}
		groups.set(key, group);
		if (groups.size > 10000) {
			throw new Error("Grouping cardinality limit exceeded; narrow the query");
		}
	}
	return {
		groups: [...groups]
			.sort(([a], [b]) => compareText(a, b))
			.map(([, group]) => ({
				values: group.values,
				events: group.events,
				actors: group.actors.size,
				...(query.sumProperty ? { sum: group.sum } : {}),
			})),
		exact: true,
	};
}
function compareText(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}
