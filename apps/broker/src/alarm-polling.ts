import { and, eq } from "drizzle-orm";

import { db, AlarmEntryStatus, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

const HANDLER_URL = process.env.HANDLER_URL || "http://localhost:8080";
const ALARM_POLL_INTERVAL =
	Number(process.env.ALARM_POLL_INTERVAL) || 1000;

async function processAlarmEntry(
	entry: typeof tables.alarmEntry.$inferSelect & {
		alarm: typeof tables.alarm.$inferSelect | null;
	},
): Promise<void> {
	if (!entry.deploymentHost) {
		logger.warn("Alarm entry missing deploymentHost, skipping", {
			alarmEntryId: entry.id,
		});
		await db
			.update(tables.alarmEntry)
			.set({ status: AlarmEntryStatus.CANCELLED })
			.where(
				and(
					eq(tables.alarmEntry.id, entry.id),
					eq(tables.alarmEntry.alarmId, entry.alarmId),
				),
			);
		return;
	}

	try {
		const response = await fetch(`${HANDLER_URL}/_ploy/alarm/fire`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Ploy-Alarm-Fire": "true",
				"X-Ploy-Alarm-Id": entry.id,
				"X-Ploy-Alarm-Name": entry.alarm?.name ?? "",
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
			throw new Error(
				`Handler returned ${response.status}: ${errorText}`,
			);
		}

		const result = await response.json();
		if (!result.success) {
			throw new Error(result.error || "Alarm processing failed");
		}

		const entryWhere = and(
			eq(tables.alarmEntry.id, entry.id),
			eq(tables.alarmEntry.alarmId, entry.alarmId),
		);

		if (entry.intervalMs) {
			// Recurring alarm: reschedule at next interval
			const nextTime = new Date(
				entry.scheduledTime.getTime() + entry.intervalMs,
			);
			await db
				.update(tables.alarmEntry)
				.set({ scheduledTime: nextTime })
				.where(entryWhere);

			logger.info("Recurring alarm fired and rescheduled", {
				alarmEntryId: entry.id,
				alarmName: entry.alarm?.name,
				nextScheduledTime: nextTime.toISOString(),
			});
		} else {
			// One-shot alarm: mark as fired
			await db
				.update(tables.alarmEntry)
				.set({ status: AlarmEntryStatus.FIRED })
				.where(entryWhere);

			logger.info("Alarm fired", {
				alarmEntryId: entry.id,
				alarmName: entry.alarm?.name,
			});
		}
	} catch (error) {
		const errorMessage =
			error instanceof Error ? error.message : String(error);
		logger.error("Alarm processing error", {
			alarmEntryId: entry.id,
			error: errorMessage,
		});

		// Retry with backoff: push scheduledTime forward by 5 seconds
		await db
			.update(tables.alarmEntry)
			.set({
				scheduledTime: new Date(Date.now() + 5000),
			})
			.where(
				and(
					eq(tables.alarmEntry.id, entry.id),
					eq(tables.alarmEntry.alarmId, entry.alarmId),
				),
			);
	}
}

async function pollAlarmEntries(): Promise<void> {
	try {
		const pendingEntries = await db.query.alarmEntry.findMany({
			where: {
				status: AlarmEntryStatus.PENDING,
				scheduledTime: { lte: new Date() },
			},
			with: {
				alarm: true,
			},
			limit: 50,
			orderBy: (t, { asc }) => asc(t.scheduledTime),
		});

		for (const entry of pendingEntries) {
			processAlarmEntry(entry).catch((error) => {
				logger.error("Unexpected error processing alarm entry", {
					alarmEntryId: entry.id,
					error:
						error instanceof Error ? error.message : String(error),
				});
			});
		}
	} catch (error) {
		logger.error("Error polling alarm entries", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

export function startAlarmPolling(): void {
	setInterval(pollAlarmEntries, ALARM_POLL_INTERVAL);
	logger.info("Alarm entry polling started", {
		intervalMs: ALARM_POLL_INTERVAL,
	});
}
