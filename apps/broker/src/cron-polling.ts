import { and, eq, ne, or, isNull, sql } from "drizzle-orm";

import { db, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	cronMatchesDate,
	parseCronExpression,
	type CronField,
} from "@meetploy/shared";
import { triggerCronBinding } from "@meetploy/tools";

const CRON_POLL_INTERVAL_MS = Number(process.env.CRON_POLL_INTERVAL) || 15_000;

async function pollCronBindings(): Promise<void> {
	const now = new Date();
	const currentMinute = Math.floor(now.getTime() / 60_000);

	try {
		const bindings = await db.query.projectCronBinding.findMany({});

		for (const binding of bindings) {
			if (binding.lastTriggeredMinute === currentMinute) {
				continue;
			}

			let fields: CronField[];
			try {
				fields = parseCronExpression(binding.cronExpression);
			} catch (err) {
				logger.error("Invalid cron expression", {
					bindingId: binding.id,
					expression: binding.cronExpression,
					error: err instanceof Error ? err.message : String(err),
				});
				continue;
			}

			if (!cronMatchesDate(fields, now)) {
				continue;
			}

			// Atomically claim this minute to prevent duplicate triggers across
			// multiple broker instances or polling cycles.
			const claimed = await db
				.update(tables.projectCronBinding)
				.set({ lastTriggeredMinute: currentMinute })
				.where(
					and(
						eq(tables.projectCronBinding.id, binding.id),
						or(
							isNull(tables.projectCronBinding.lastTriggeredMinute),
							ne(
								tables.projectCronBinding.lastTriggeredMinute,
								sql`${currentMinute}`,
							),
						),
					),
				)
				.returning();

			if (claimed.length === 0) {
				continue;
			}

			triggerCronBinding(binding, { scheduledTime: now }).catch((err) => {
				logger.error("Unexpected cron trigger error", {
					bindingId: binding.id,
					err: err instanceof Error ? err : new Error(String(err)),
				});
			});
		}
	} catch (err) {
		logger.error("Error polling cron bindings", {
			err: err instanceof Error ? err : new Error(String(err)),
		});
	}
}

export function startCronPolling(): () => Promise<void> {
	const interval = setInterval(() => {
		void pollCronBindings();
	}, CRON_POLL_INTERVAL_MS);

	logger.info("Cron polling started", {
		intervalMs: CRON_POLL_INTERVAL_MS,
	});

	return async () => {
		clearInterval(interval);
	};
}
