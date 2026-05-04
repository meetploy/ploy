import { randomUUID } from "node:crypto";

import * as logger from "@/utils/logger.js";

import {
	cronMatchesDate,
	parseCronExpression,
	type CronField,
} from "@meetploy/shared";

import type { SqliteDatabase } from "@/utils/sqlite-db.js";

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
