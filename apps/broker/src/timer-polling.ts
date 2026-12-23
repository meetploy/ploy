import { and, eq, sql } from "drizzle-orm";

import { db, TimerEntryStatus, tables } from "@meetploy/db";
import { runBackgroundTask } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import { handlerInternalFetch, startPollingLoop } from "@meetploy/tools";

import { activeScopeSql } from "./active-scope.js";
import { buildTrustedDeploymentHeaders } from "./delivery-headers.js";
import { InFlightWork, type StopPolling } from "./in-flight.js";
import { measureBrokerPoll } from "./poll-metrics.js";

const TIMER_POLL_INTERVAL = Number(process.env.TIMER_POLL_INTERVAL) || 1000;

/**
 * How long a claimed timer entry stays invisible to other polls. Long enough to
 * cover a slow handler call, short enough that a broker that died mid-fire does
 * not strand the entry for long.
 */
const TIMER_CLAIM_LEASE_SECONDS = 60;

let isShuttingDown = false;
let dropsUnfiredClaims = false;
const firings = new InFlightWork();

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
		const response = await handlerInternalFetch(
			entry.deploymentHost,
			"/_ploy/timer/fire",
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Ploy-Timer-Fire": "true",
					"X-Ploy-Timer-Id": entry.id,
					"X-Ploy-Timer-Name": entry.timer?.name ?? "",
					"X-Ploy-Host": entry.deploymentHost,
					...buildTrustedDeploymentHeaders(entry),
				},
				body: JSON.stringify({
					scheduledTime: entry.scheduledTime.getTime(),
					payload: entry.payload,
					intervalMs: entry.intervalMs ?? undefined,
				}),
			},
		);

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

/**
 * Take a short lease on the due entries before any of them fire.
 *
 * Firing is deliberately not awaited, so without a lease the next poll — a
 * second later — would re-select the same entries and fire them again. The
 * lease expires so an entry whose broker died is retried rather than stranded,
 * and `for update skip locked` keeps concurrent brokers off each other's rows.
 *
 * Due entries of a deleted project or organization are cancelled in the same
 * statement instead of being claimed, so they never fire.
 */
export async function claimDueTimerEntries(limit = 50): Promise<string[]> {
	const claimed = await db.execute(sql`
		with due_entries as materialized (
			select id, timer_id, ${activeScopeSql(
				sql`(select timer.organization_id from timer where timer.id = timer_entry.timer_id)`,
				sql`timer_entry.source_project_id`,
			)} as active
			from timer_entry
			where status = ${TimerEntryStatus.PENDING}
				and scheduled_time <= now()
				and (claimed_at is null or claimed_at < now() - make_interval(secs => ${TIMER_CLAIM_LEASE_SECONDS}))
			order by scheduled_time
			for update skip locked
			limit ${limit}
		), cancelled as (
			update timer_entry
			set status = ${TimerEntryStatus.CANCELLED}
			from due_entries
			where timer_entry.id = due_entries.id
				and timer_entry.timer_id = due_entries.timer_id
				and not due_entries.active
		)
		update timer_entry
		set claimed_at = now()
		from due_entries
		where timer_entry.id = due_entries.id
			and timer_entry.timer_id = due_entries.timer_id
			and due_entries.active
		returning timer_entry.id
	`);

	return (claimed.rows as unknown as { id: string }[]).map((row) => row.id);
}

async function pollTimerEntries(): Promise<void> {
	if (isShuttingDown) {
		return;
	}

	const claimedIds = await claimDueTimerEntries();

	if (claimedIds.length === 0) {
		return;
	}

	const pendingEntries = await db.query.timerEntry.findMany({
		where: {
			id: { in: claimedIds },
		},
		with: {
			timer: true,
		},
		orderBy: (t, { asc }) => asc(t.scheduledTime),
	});

	for (const entry of pendingEntries) {
		// A shutdown that waits for timers also fires what was claimed as it
		// began: no other broker can claim it before the lease expires.
		if (dropsUnfiredClaims) {
			break;
		}

		firings.track(
			processTimerEntry(entry).catch((error) => {
				logger.error("Unexpected error processing timer entry", {
					timerEntryId: entry.id,
					error: error instanceof Error ? error.message : String(error),
				});
			}),
		);
	}
}

export function startTimerPolling(): StopPolling {
	const loop = startPollingLoop({
		name: "timer-entries",
		intervalMs: TIMER_POLL_INTERVAL,
		poll: () =>
			runBackgroundTask(
				{ serviceName: "ploy-broker", action: "poll-timers" },
				() => measureBrokerPoll("timer_poll", pollTimerEntries),
			),
	});

	// Return cleanup function for graceful shutdown
	return async ({ waitForWork = false } = {}) => {
		isShuttingDown = true;
		dropsUnfiredClaims = !waitForWork;
		await loop.stop();
		if (waitForWork) {
			await firings.settled();
		}
	};
}
