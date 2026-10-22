import { randomUUID } from "node:crypto";

import * as logger from "@/utils/logger.js";

import {
	mostRecentTick,
	parseCronExpression,
	type CronField,
} from "@meetploy/shared";

import type { SqliteDatabase } from "@/utils/sqlite-db.js";

// Poll once per second so 6-field (sub-minute) schedules fire on time.
const POLL_INTERVAL_MS = 1000;
// Scan back a full minute (plus margin) so minute-granularity schedules still
// fire when the scheduler starts partway through the matching minute, matching
// the pre-second-granularity behavior. Sub-minute schedules coalesce to the most
// recent tick, and per-tick dedup prevents duplicate fires, so a wide window is
// safe.
const TICK_LOOKBACK_SECONDS = 65;

export interface CronScheduler {
	start: () => void;
	stop: () => void;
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
		{ expression: string; fields: CronField[]; lastTriggeredTick: number }
	>();

	// Pre-parse all cron expressions
	for (const [name, expression] of Object.entries(cronBindings)) {
		try {
			const fields = parseCronExpression(expression);
			parsedCrons.set(name, { expression, fields, lastTriggeredTick: -1 });
		} catch (err) {
			logger.error(
				`Failed to parse cron expression for '${name}': ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	async function checkCrons(): Promise<void> {
		const now = new Date();

		for (const [name, cron] of parsedCrons) {
			const tick = mostRecentTick(cron.fields, now, TICK_LOOKBACK_SECONDS);
			if (!tick) {
				continue;
			}

			// Fire each matching tick at most once (idempotency by epoch-second).
			const tickSecond = Math.floor(tick.getTime() / 1000);
			if (tickSecond <= cron.lastTriggeredTick) {
				continue;
			}
			cron.lastTriggeredTick = tickSecond;

			await triggerScheduledHandler(db, name, cron.expression, tick, workerUrl);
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

			interval = setInterval(() => {
				checkCrons().catch((err) => {
					logger.error(
						`Cron check error: ${err instanceof Error ? err.message : String(err)}`,
					);
				});
			}, POLL_INTERVAL_MS);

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

export async function triggerScheduledHandler(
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
		// All trigger metadata is carried in headers; omit the body so the
		// worker handler doesn't leave an unread request stream open
		// after responding (workerd: "Can't read from request stream after
		// response has been sent.").
		const response = await fetch(workerUrl, {
			method: "POST",
			headers: {
				"X-Ploy-Cron-Trigger": "true",
				"X-Ploy-Cron-Name": cronName,
				"X-Ploy-Cron-Expression": cronExpression,
				"X-Ploy-Cron-Execution-Id": executionId,
				"X-Ploy-Cron-Scheduled-Time": String(triggerTime.getTime()),
			},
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
