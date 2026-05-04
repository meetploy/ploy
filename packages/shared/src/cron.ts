// Shared cron expression parser for the broker and emulator schedulers.
//
// All cron schedules are evaluated in UTC. This matches the behavior of
// hosted cron services (Cloudflare, AWS EventBridge) and avoids
// non-determinism between developer machines and production servers.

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

/** Parse a 5-field cron expression: minute hour day-of-month month day-of-week. */
export function parseCronExpression(expression: string): CronField[] {
	const parts = expression.trim().split(/\s+/);
	if (parts.length !== 5) {
		throw new Error(
			`Invalid cron expression: ${expression} (expected 5 fields)`,
		);
	}

	return [
		parseCronField(parts[0], 0, 59), // minute
		parseCronField(parts[1], 0, 23), // hour
		parseCronField(parts[2], 1, 31), // day of month
		parseCronField(parts[3], 1, 12), // month
		parseCronField(parts[4], 0, 6), // day of week (0 = Sunday)
	];
}

/** Returns true if the given UTC date matches the cron expression fields. */
export function cronMatchesDate(fields: CronField[], date: Date): boolean {
	return (
		fields[0].values.has(date.getUTCMinutes()) &&
		fields[1].values.has(date.getUTCHours()) &&
		fields[2].values.has(date.getUTCDate()) &&
		fields[3].values.has(date.getUTCMonth() + 1) &&
		fields[4].values.has(date.getUTCDay())
	);
}
