// Shared cron expression parser for the broker and emulator schedulers.
//
// All cron schedules are evaluated in UTC. This matches the behavior of
// hosted cron services (Cloudflare, AWS EventBridge) and avoids
// non-determinism between developer machines and production servers.

/**
 * How long a cron run may take before it is recorded as failed. Until then it
 * holds back the next tick of its own trigger and takes one of the runs its
 * project may have at once.
 */
export const CRON_RUN_LIMIT_MS = 60 * 60 * 1000;

/**
 * A project on Free has one run at once, so one that hangs holds back all its
 * triggers. Self-hosted Ploy keeps the longer limit.
 */
const HOSTED_FREE_CRON_RUN_LIMIT_MS = 15 * 60 * 1000;

/** An unknown plan gets the longer limit, so that no paid run is cut off. */
export function cronRunLimitMs(
	plan: string | null | undefined,
	env: Record<string, string | undefined>,
): number {
	return plan === "free" && env.HOSTED === "true"
		? HOSTED_FREE_CRON_RUN_LIMIT_MS
		: CRON_RUN_LIMIT_MS;
}

export interface CronField {
	values: Set<number>;
}

function parseCronField(field: string, min: number, max: number): CronField {
	const values = new Set<number>();

	for (const part of field.split(",")) {
		const trimmed = part.trim();

		if (trimmed === "*") {
			for (let i = min; i <= max; i++) {
				values.add(i);
			}
			continue;
		}

		const stepMatch = trimmed.match(/^(.+)\/(\d+)$/);
		if (stepMatch) {
			const step = parseInt(stepMatch[2], 10);
			if (!Number.isFinite(step) || step <= 0) {
				throw new Error(
					`Invalid cron step '${stepMatch[2]}' (must be a positive integer)`,
				);
			}

			const base = stepMatch[1];

			let start = min;
			let end = max;

			if (base !== "*") {
				const rangeMatch = base.match(/^(\d+)-(\d+)$/);
				if (rangeMatch) {
					start = parseInt(rangeMatch[1], 10);
					end = parseInt(rangeMatch[2], 10);
				} else {
					start = parseInt(base, 10);
				}
			}

			if (start < min || start > max || end < min || end > max) {
				throw new Error(
					`Cron field range ${start}-${end} is out of bounds (${min}-${max})`,
				);
			}

			for (let i = start; i <= end; i += step) {
				values.add(i);
			}
			continue;
		}

		const rangeMatch = trimmed.match(/^(\d+)-(\d+)$/);
		if (rangeMatch) {
			const start = parseInt(rangeMatch[1], 10);
			const end = parseInt(rangeMatch[2], 10);
			if (start < min || start > max || end < min || end > max) {
				throw new Error(
					`Cron field range ${start}-${end} is out of bounds (${min}-${max})`,
				);
			}
			for (let i = start; i <= end; i++) {
				values.add(i);
			}
			continue;
		}

		const num = parseInt(trimmed, 10);
		if (isNaN(num)) {
			throw new Error(
				`Invalid cron field value: '${trimmed}' (expected number, range, step, or wildcard)`,
			);
		}
		if (num < min || num > max) {
			throw new Error(
				`Cron field value ${num} is out of range (${min}-${max})`,
			);
		}
		values.add(num);
	}

	return { values };
}

/**
 * Parse a cron expression into fields, always normalized to 6 fields with
 * seconds first: second minute hour day-of-month month day-of-week.
 *
 * Both the standard 5-field form (minute hour dom month dow) and the extended
 * 6-field form (with a leading seconds field) are accepted. A 5-field
 * expression is treated as firing at second 0 of every matching minute, which
 * preserves the historical once-per-minute behavior.
 */
export function parseCronExpression(expression: string): CronField[] {
	const parts = expression.trim().split(/\s+/);
	if (parts.length !== 5 && parts.length !== 6) {
		throw new Error(
			`Invalid cron expression: ${expression} (expected 5 or 6 fields)`,
		);
	}

	// A 5-field expression pins seconds to 0; a 6-field expression parses the
	// leading seconds field explicitly.
	const [secondPart, rest] =
		parts.length === 6 ? [parts[0], parts.slice(1)] : ["0", parts];

	return [
		parseCronField(secondPart, 0, 59), // second
		parseCronField(rest[0], 0, 59), // minute
		parseCronField(rest[1], 0, 23), // hour
		parseCronField(rest[2], 1, 31), // day of month
		parseCronField(rest[3], 1, 12), // month
		parseCronField(rest[4], 0, 6), // day of week (0 = Sunday)
	];
}

/**
 * Returns true if the given UTC date matches the cron fields.
 *
 * Accepts either normalized 6-field arrays (seconds first, as produced by
 * `parseCronExpression`) or legacy 5-field arrays without a seconds field, in
 * which case the seconds component is ignored.
 */
export function cronMatchesDate(fields: CronField[], date: Date): boolean {
	const hasSeconds = fields.length === 6;
	if (hasSeconds && !fields[0].values.has(date.getUTCSeconds())) {
		return false;
	}

	const off = hasSeconds ? 1 : 0;
	return (
		fields[off].values.has(date.getUTCMinutes()) &&
		fields[off + 1].values.has(date.getUTCHours()) &&
		fields[off + 2].values.has(date.getUTCDate()) &&
		fields[off + 3].values.has(date.getUTCMonth() + 1) &&
		fields[off + 4].values.has(date.getUTCDay())
	);
}

/**
 * Find the most recent second-aligned tick at or before `now` that matches the
 * cron fields, scanning back at most `lookbackSeconds` seconds. Returns the
 * matching `Date` (truncated to whole seconds) or `null` if none matched in the
 * window.
 *
 * Schedulers use this instead of a bare "does now match" check so brief poll
 * jitter (an event-loop tick that skips over the matching second) does not drop
 * a scheduled run. The returned tick doubles as an idempotency key: claim it by
 * its epoch-second and only fire if it hasn't been fired yet.
 */
export function mostRecentTick(
	fields: CronField[],
	now: Date,
	lookbackSeconds: number,
): Date | null {
	// Truncate to whole seconds so the returned tick is stable regardless of
	// sub-second poll timing.
	const base = Math.floor(now.getTime() / 1000) * 1000;
	for (let i = 0; i <= lookbackSeconds; i++) {
		const candidate = new Date(base - i * 1000);
		if (cronMatchesDate(fields, candidate)) {
			return candidate;
		}
	}
	return null;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
/** February 29 on a given weekday can be 40 years away. */
const NEXT_TICK_SEARCH_DAYS = 41 * 366;

/** The first tick after `after`, or `null` for a date that never comes. */
export function nextTick(
	fields: ReturnType<typeof parseCronExpression>,
	after: Date,
): Date | null {
	const [seconds, minutes, hours, daysOfMonth, months, daysOfWeek] = fields.map(
		({ values }) => [...values].sort((a, b) => a - b),
	);
	const today = new Date(after).setUTCHours(0, 0, 0, 0);
	for (let i = 0; i < NEXT_TICK_SEARCH_DAYS; i++) {
		const day = new Date(today + i * MS_PER_DAY);
		if (
			!daysOfMonth.includes(day.getUTCDate()) ||
			!months.includes(day.getUTCMonth() + 1) ||
			!daysOfWeek.includes(day.getUTCDay())
		) {
			continue;
		}
		for (const hour of hours) {
			for (const minute of minutes) {
				for (const second of seconds) {
					const tick =
						day.getTime() + ((hour * 60 + minute) * 60 + second) * 1000;
					if (tick > after.getTime()) {
						return new Date(tick);
					}
				}
			}
		}
	}
	return null;
}
