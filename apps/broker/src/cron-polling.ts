import { and, eq, isNull, lt, or, sql } from "drizzle-orm";

import { db, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	mostRecentTick,
	parseCronExpression,
	type CronField,
} from "@meetploy/shared";
import { triggerCronBinding } from "@meetploy/tools";

const CRON_POLL_INTERVAL_MS = Number(process.env.CRON_POLL_INTERVAL) || 1_000;

// How far back to scan for a matching tick each poll. Covers the poll interval
// plus event-loop jitter so a briefly delayed poll still catches the tick it
// slept through, without backfilling long outages.
const CRON_TICK_LOOKBACK_SECONDS = Math.max(
	5,
	Math.ceil(CRON_POLL_INTERVAL_MS / 1000) + 2,
);

async function pollCronBindings(): Promise<void> {
	const now = new Date();

	try {
		const bindings = await db.query.projectCronBinding.findMany({});

		for (const binding of bindings) {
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

			const tick = mostRecentTick(fields, now, CRON_TICK_LOOKBACK_SECONDS);
			if (!tick) {
				continue;
			}

			const tickSecond = Math.floor(tick.getTime() / 1000);
			if (
				binding.lastTriggeredTick !== null &&
				binding.lastTriggeredTick >= tickSecond
			) {
				continue;
			}

			// Atomically claim this tick to prevent duplicate triggers across
			// multiple broker instances or polling cycles. Only the poll whose
			// UPDATE advances lastTriggeredTick past a not-yet-fired value wins.
			const claimed = await db
				.update(tables.projectCronBinding)
				.set({ lastTriggeredTick: tickSecond })
				.where(
					and(
						eq(tables.projectCronBinding.id, binding.id),
						or(
							isNull(tables.projectCronBinding.lastTriggeredTick),
							lt(
								tables.projectCronBinding.lastTriggeredTick,
								sql`${tickSecond}`,
							),
						),
					),
				)
				.returning();

			if (claimed.length === 0) {
				continue;
			}

			triggerCronBinding(binding, { scheduledTime: tick }).catch((err) => {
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
