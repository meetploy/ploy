import { and, eq, isNull, lt, or } from "drizzle-orm";

import { db, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	mostRecentTick,
	parseCronExpression,
	type CronField,
} from "@meetploy/shared";
import { startPollingLoop, triggerCronBinding } from "@meetploy/tools";

const CRON_POLL_INTERVAL_MS = Number(process.env.CRON_POLL_INTERVAL) || 1_000;

// How far back to scan for a matching tick each poll. Must cover a full minute:
// the coarsest schedules (5-field, or any 6-field with the seconds field pinned)
// tick at most once per minute at second 0, so a poll that starts, restarts, or
// is stalled until later in the matching minute must still find that tick and
// fire it — matching the pre-second-granularity behavior where any poll during
// the matching minute fired once. The extra margin absorbs the poll interval and
// event-loop jitter. Sub-minute schedules simply coalesce to the most recent
// tick (standard cron semantics), and duplicate fires are prevented by the
// lastTriggeredTick claim, so a wide window is safe. Long outages are not
// backfilled.
const CRON_TICK_LOOKBACK_SECONDS =
	60 + Math.ceil(CRON_POLL_INTERVAL_MS / 1000) + 2;

// Bindings whose expression has already been reported as unparseable, so the
// warning is emitted once per binding instead of once per poll.
const reportedInvalidExpressions = new Map<string, string>();

let isShuttingDown = false;

async function pollCronBindings(): Promise<void> {
	const now = new Date();

	const bindings = await db.query.projectCronBinding.findMany({});

	for (const binding of bindings) {
		if (isShuttingDown) {
			break;
		}

		let fields: CronField[];
		try {
			fields = parseCronExpression(binding.cronExpression);
		} catch (err) {
			// A stored expression never becomes valid on its own, so reporting it
			// once per binding is enough — at poll cadence it would otherwise emit
			// an alert every second for as long as the binding exists.
			if (
				reportedInvalidExpressions.get(binding.id) !== binding.cronExpression
			) {
				reportedInvalidExpressions.set(binding.id, binding.cronExpression);
				logger.warn("Invalid cron expression, skipping binding", {
					bindingId: binding.id,
					expression: binding.cronExpression,
					error: err instanceof Error ? err.message : String(err),
				});
			}
			continue;
		}
		reportedInvalidExpressions.delete(binding.id);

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
						lt(tables.projectCronBinding.lastTriggeredTick, tickSecond),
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
}

export function startCronPolling(): () => Promise<void> {
	const loop = startPollingLoop({
		name: "cron-bindings",
		intervalMs: CRON_POLL_INTERVAL_MS,
		poll: pollCronBindings,
	});

	return async () => {
		isShuttingDown = true;
		await loop.stop();
	};
}
