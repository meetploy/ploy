import { and, eq } from "drizzle-orm";

import { db, TimerEntryStatus, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { startPollingLoop } from "@meetploy/tools";

const HANDLER_URL = process.env.HANDLER_URL || "http://localhost:8080";
const TIMER_POLL_INTERVAL = Number(process.env.TIMER_POLL_INTERVAL) || 1000;

let isShuttingDown = false;

async function processTimerEntry(
	entry: typeof tables.timerEntry.$inferSelect & {
		timer: typeof tables.timer.$inferSelect | null;
	},
): Promise<void> {
	if (!entry.deploymentHost) {
		logger.warn("Timer entry missing deploymentHost, skipping", {
			timerEntryId: entry.id,
		});
		await db
			.update(tables.timerEntry)
			.set({ status: TimerEntryStatus.CANCELLED })
			.where(
				and(
					eq(tables.timerEntry.id, entry.id),
					eq(tables.timerEntry.timerId, entry.timerId),
				),
			);
		return;
	}

	try {
		const response = await fetch(`${HANDLER_URL}/_ploy/timer/fire`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Ploy-Timer-Fire": "true",
				"X-Ploy-Timer-Id": entry.id,
				"X-Ploy-Timer-Name": entry.timer?.name ?? "",
				"X-Ploy-Host": entry.deploymentHost,
			},
			body: JSON.stringify({
				scheduledTime: entry.scheduledTime.getTime(),
				payload: entry.payload,
				intervalMs: entry.intervalMs ?? undefined,
			}),
		});

		if (!response.ok) {
			const errorText = await response.text();
			throw new Error(`Handler returned ${response.status}: ${errorText}`);
		}

		const result = await response.json();
		if (!result.success) {
			throw new Error(result.error || "Timer processing failed");
		}

		const entryWhere = and(
			eq(tables.timerEntry.id, entry.id),
			eq(tables.timerEntry.timerId, entry.timerId),
		);

		if (entry.intervalMs) {
			// Recurring timer: reschedule at next interval
			const nextTime = new Date(
				entry.scheduledTime.getTime() + entry.intervalMs,
			);
			await db
				.update(tables.timerEntry)
				.set({ scheduledTime: nextTime })
				.where(entryWhere);

			logger.info("Recurring timer fired and rescheduled", {
				timerEntryId: entry.id,
				timerName: entry.timer?.name,
				nextScheduledTime: nextTime.toISOString(),
			});
		} else {
			// One-shot timer: mark as fired
			await db
				.update(tables.timerEntry)
				.set({ status: TimerEntryStatus.FIRED })
				.where(entryWhere);

			logger.info("Timer fired", {
				timerEntryId: entry.id,
				timerName: entry.timer?.name,
			});
		}
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		logger.error("Timer processing error", {
			timerEntryId: entry.id,
			error: errorMessage,
		});

		// Retry with backoff: push scheduledTime forward by 5 seconds
		await db
			.update(tables.timerEntry)
			.set({
				scheduledTime: new Date(Date.now() + 5000),
			})
			.where(
				and(
					eq(tables.timerEntry.id, entry.id),
					eq(tables.timerEntry.timerId, entry.timerId),
				),
			);
	}
}

async function pollTimerEntries(): Promise<void> {
	if (isShuttingDown) {
		return;
	}

	const pendingEntries = await db.query.timerEntry.findMany({
		where: {
			status: TimerEntryStatus.PENDING,
			scheduledTime: { lte: new Date() },
		},
		with: {
			timer: true,
		},
		limit: 50,
		orderBy: (t, { asc }) => asc(t.scheduledTime),
	});

	for (const entry of pendingEntries) {
		if (isShuttingDown) {
			break;
		}

		processTimerEntry(entry).catch((error) => {
			logger.error("Unexpected error processing timer entry", {
				timerEntryId: entry.id,
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}
}

export function startTimerPolling(): () => Promise<void> {
	const loop = startPollingLoop({
		name: "timer-entries",
		intervalMs: TIMER_POLL_INTERVAL,
		poll: pollTimerEntries,
	});

	// Return cleanup function for graceful shutdown
	return async () => {
		isShuttingDown = true;
		await loop.stop();
	};
}
