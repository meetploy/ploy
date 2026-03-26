import { randomUUID } from "node:crypto";

import * as logger from "@/utils/logger.js";

import type { SqliteDatabase } from "@/utils/sqlite-db.js";

export interface CronScheduler {
	start: () => void;
	stop: () => void;
}

interface CronField {
	values: Set<number>;
}

// Parse a single cron field into a set of matching values.
// Supports: *, specific numbers, ranges (1-5), steps (star/5, 1-10/2), and lists (1,3,5).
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

		// Handle step values: */5 or 1-10/2
		const stepMatch = trimmed.match(/^(.+)\/(\d+)$/);
		if (stepMatch) {
			const step = parseInt(stepMatch[2], 10);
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

		// Handle ranges: 1-5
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

		// Handle single values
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
 * Parse a cron expression (5 fields) into an array of CronField objects.
 * Fields: minute hour day-of-month month day-of-week
 */
function parseCronExpression(expression: string): CronField[] {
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
		parseCronField(parts[4], 0, 6), // day of week (0=Sunday)
	];
}

/**
 * Check if a cron expression matches the given date.
 */
function cronMatchesDate(fields: CronField[], date: Date): boolean {
	const minute = date.getMinutes();
	const hour = date.getHours();
	const dayOfMonth = date.getDate();
	const month = date.getMonth() + 1; // JS months are 0-indexed
	const dayOfWeek = date.getDay(); // 0=Sunday

	return (
		fields[0].values.has(minute) &&
		fields[1].values.has(hour) &&
		fields[2].values.has(dayOfMonth) &&
		fields[3].values.has(month) &&
		fields[4].values.has(dayOfWeek)
	);
}

/**
 * Creates a cron scheduler that periodically checks cron expressions
 * and invokes the worker's scheduled handler.
 */
export function createCronScheduler(
	db: SqliteDatabase,
	cronBindings: Record<string, string>,
	workerUrl: string,
): CronScheduler {
	let interval: ReturnType<typeof setInterval> | null = null;
	const parsedCrons = new Map<
		string,
		{ expression: string; fields: CronField[] }
	>();
	let lastCheckedMinute = -1;

	// Pre-parse all cron expressions
	for (const [name, expression] of Object.entries(cronBindings)) {
		try {
			const fields = parseCronExpression(expression);
			parsedCrons.set(name, { expression, fields });
		} catch (err) {
			logger.error(
				`Failed to parse cron expression for '${name}': ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	async function checkCrons(): Promise<void> {
		const now = new Date();
		const currentMinute = Math.floor(now.getTime() / 60000);

		// Only check once per minute
		if (currentMinute === lastCheckedMinute) {
			return;
		}
		lastCheckedMinute = currentMinute;

		for (const [name, cron] of parsedCrons) {
			if (cronMatchesDate(cron.fields, now)) {
				await triggerScheduledHandler(
					db,
					name,
					cron.expression,
					now,
					workerUrl,
				);
			}
		}
	}

	return {
		start() {
			if (interval) {
				return;
			}

			logger.log(`Cron scheduler started with ${parsedCrons.size} trigger(s)`);
			for (const [name, cron] of parsedCrons) {
				logger.log(`  ${name}: ${cron.expression}`);
			}

			// Check every 15 seconds to ensure we don't miss a minute boundary
			interval = setInterval(() => {
				checkCrons().catch((err) => {
					logger.error(
						`Cron check error: ${err instanceof Error ? err.message : String(err)}`,
					);
				});
			}, 15000);

			// Run an initial check immediately
			checkCrons().catch(() => {});
		},
		stop() {
			if (interval) {
				clearInterval(interval);
				interval = null;
			}
		},
	};
}

async function triggerScheduledHandler(
	db: SqliteDatabase,
	cronName: string,
	cronExpression: string,
	triggerTime: Date,
	workerUrl: string,
): Promise<void> {
	const executionId = randomUUID();
	const now = Math.floor(Date.now() / 1000);

	// Record the execution start
	db.prepare(
		`INSERT INTO cron_executions (id, cron_name, cron_expression, status, triggered_at)
		 VALUES (?, ?, ?, 'running', ?)`,
	).run(executionId, cronName, cronExpression, now);

	logger.log(
		`[cron] Triggering '${cronName}' (${cronExpression}) execution=${executionId}`,
	);

	try {
		const response = await fetch(workerUrl, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Ploy-Cron-Trigger": "true",
				"X-Ploy-Cron-Name": cronName,
				"X-Ploy-Cron-Expression": cronExpression,
				"X-Ploy-Cron-Execution-Id": executionId,
				"X-Ploy-Cron-Scheduled-Time": String(triggerTime.getTime()),
			},
			body: JSON.stringify({
				cron: cronExpression,
				scheduledTime: triggerTime.getTime(),
			}),
		});

		const completedAt = Math.floor(Date.now() / 1000);
		const durationMs = Date.now() - triggerTime.getTime();

		if (response.ok) {
			db.prepare(
				`UPDATE cron_executions SET status = 'completed', completed_at = ?, duration_ms = ? WHERE id = ?`,
			).run(completedAt, durationMs, executionId);
			logger.log(
				`[cron] '${cronName}' completed successfully (${durationMs}ms)`,
			);
		} else {
			const errorText = await response.text();
			db.prepare(
				`UPDATE cron_executions SET status = 'failed', completed_at = ?, duration_ms = ?, error = ? WHERE id = ?`,
			).run(completedAt, durationMs, errorText, executionId);
			logger.error(`[cron] '${cronName}' failed: ${errorText}`);
		}
	} catch (err) {
		const completedAt = Math.floor(Date.now() / 1000);
		const errorMessage = err instanceof Error ? err.message : String(err);
		db.prepare(
			`UPDATE cron_executions SET status = 'failed', completed_at = ?, error = ? WHERE id = ?`,
		).run(completedAt, errorMessage, executionId);
		logger.error(`[cron] '${cronName}' error: ${errorMessage}`);
	}
}
