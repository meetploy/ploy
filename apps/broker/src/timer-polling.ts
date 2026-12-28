import { and, eq, inArray, sql } from "drizzle-orm";

import { db, TimerEntryStatus, tables } from "@meetploy/db";
import { runBackgroundTask } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import { handlerInternalFetch, startPollingLoop } from "@meetploy/tools";

import { activeScopeSql } from "./active-scope.js";
import { withRenewedClaim } from "./claim-renewal.js";
import { buildTrustedDeploymentHeaders } from "./delivery-headers.js";
import { InFlightWork, type StopPolling } from "./in-flight.js";
import { measureBrokerPoll } from "./poll-metrics.js";

const TIMER_POLL_INTERVAL = Number(process.env.TIMER_POLL_INTERVAL) || 1000;

/**
 * How long a claimed timer entry stays invisible to other polls. The broker
 * renews its claim while the handler runs, so this is how long an entry whose
 * broker died mid-fire waits.
 */
const TIMER_CLAIM_LEASE_SECONDS = 60;
const TIMER_CLAIM_RENEWAL_MS = 20 * 1000;

/** How long a handler may take before the fire counts as failed. */
const TIMER_FIRE_LIMIT_MS = 30 * 60 * 1000;

let isShuttingDown = false;
let dropsUnfiredClaims = false;
const firings = new InFlightWork();

/** Where the last batch ended, so that the next one starts after it. */
let lastOwner = "";

export async function processTimerEntry(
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

	const { deploymentHost, claimedAt } = entry;
	if (!claimedAt) {
		// Set again since the claim, so it fires at its new time.
		return;
	}
	const startedAt = performance.now();
	// More than one while it is unknown whether a renewal was saved.
	let claims = [claimedAt];
	// Another broker, or a handler that sets its timer again, changes the claim.
	const isStillOurs = () =>
		and(
			eq(tables.timerEntry.id, entry.id),
			eq(tables.timerEntry.timerId, entry.timerId),
			inArray(tables.timerEntry.claimedAt, claims),
		);
	const renewClaim = async () => {
		// By the clock of the claim, the database's: this one may be off.
		const renewedAt = new Date(
			claimedAt.getTime() + performance.now() - startedAt,
		);
		const update = db
			.update(tables.timerEntry)
			.set({ claimedAt: renewedAt })
			.where(isStillOurs());
		claims.push(renewedAt);
		await update;
		claims = [renewedAt];
	};

	try {
		await withRenewedClaim(TIMER_CLAIM_RENEWAL_MS, renewClaim, async () => {
			const response = await handlerInternalFetch(
				deploymentHost,
				"/_ploy/timer/fire",
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Ploy-Timer-Fire": "true",
						"X-Ploy-Timer-Id": entry.id,
						"X-Ploy-Timer-Name": entry.timer?.name ?? "",
						"X-Ploy-Host": deploymentHost,
						...buildTrustedDeploymentHeaders(entry),
					},
					body: JSON.stringify({
						scheduledTime: entry.scheduledTime.getTime(),
						payload: entry.payload,
						intervalMs: entry.intervalMs ?? undefined,
					}),
					signal: AbortSignal.timeout(TIMER_FIRE_LIMIT_MS),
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
		});

		if (entry.intervalMs) {
			// Recurring timer: reschedule at next interval
			const nextTime = new Date(
				entry.scheduledTime.getTime() + entry.intervalMs,
			);
			await db
				.update(tables.timerEntry)
				// The first claim again, so renewals do not delay the next fire.
				.set({ scheduledTime: nextTime, claimedAt })
				.where(isStillOurs());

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
				.where(isStillOurs());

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
				claimedAt,
			})
			.where(isStillOurs());
	}
}

async function isOwnerIndexValid(): Promise<boolean> {
	const { rows } = await db.execute(sql`
		select from pg_index
		where indexrelid = to_regclass('timer_entry_pending_owner_idx') and indisvalid
	`);
	return rows.length > 0;
}

interface ClaimedTimerEntry {
	id: string;
	timerId: string;
}

/**
 * Take a short lease on the due entries before any of them fire.
 *
 * Firing is deliberately not awaited, so without a lease the next poll — a
 * second later — would re-select the same entries and fire them again. The
 * lease expires so an entry whose broker died is retried rather than stranded,
 * and `for update skip locked` keeps concurrent brokers off each other's rows.
 *
 * While everything due fits into one batch, the batch is simply that. Otherwise
 * projects take turns: a batch holds the oldest due entry of each project before
 * the second one of any, and the next batch starts after the project this one
 * ended with. Both ways read only a few entries per project through an index,
 * however many are waiting. An entry id is unique only within its timer.
 *
 * Taking turns needs `timer_entry_pending_owner_idx`. While it is missing or not
 * valid, a batch is the oldest due entries, whoever they belong to.
 *
 * Due entries of a deleted project or organization are cancelled in the same
 * statement instead of being claimed, so they never fire.
 */
export async function claimDueTimerEntries(
	limit = 50,
): Promise<ClaimedTimerEntry[]> {
	// A literal, so that the planner can use the partial index.
	const isPending = () =>
		sql`timer_entry.status = ${sql.raw(`'${TimerEntryStatus.PENDING}'`)}`;
	const isDue = () => sql`(
		${isPending()}
		and timer_entry.scheduled_time <= now()
		and (
			timer_entry.claimed_at is null
			or timer_entry.claimed_at < now() - make_interval(secs => ${TIMER_CLAIM_LEASE_SECONDS})
		)
	)`;
	// The project, or the timer when the entry has no project. Must match
	// `timer_entry_pending_owner_idx`.
	const owner = () =>
		sql`coalesce(timer_entry.source_project_id, timer_entry.timer_id)`;
	// In every scan that needs the index, so that the planner leaves it out.
	const takeTurns = await isOwnerIndexValid();
	const result = await db.execute(sql`
		with recursive oldest as materialized (
			select id, timer_id, scheduled_time
			from timer_entry
			where ${isDue()}
			order by scheduled_time
			-- Enough for a second broker that polls at the same moment.
			limit ${limit * 2}
		), owners as (
			(
				select ${owner()} as owner
				from timer_entry
				where ${takeTurns}
					and ${isPending()}
					and (select count(*) from oldest) > ${limit}
				order by ${owner()}
				limit 1
			)
			union all
			select next_owner.owner
			from owners
			cross join lateral (
				select ${owner()} as owner
				from timer_entry
				where ${takeTurns} and ${isPending()} and ${owner()} > owners.owner
				order by ${owner()}
				limit 1
			) next_owner
		), due_owners as materialized (
			select owner, row_number() over (order by owner <= ${lastOwner}, owner) as place
			from owners
			cross join lateral (
				select 1 from timer_entry
				where ${takeTurns} and ${isDue()} and ${owner()} = owners.owner
				order by scheduled_time
				limit 1
			) due
			order by place
			limit ${limit}
		), candidates as materialized (
			select id, timer_id, 1 as turn, row_number() over (order by scheduled_time) as place
			from oldest
			where not ${takeTurns} or (select count(*) from oldest) <= ${limit}
			union all
			select entry.id, entry.timer_id, entry.turn, due_owners.place
			from due_owners
			cross join lateral (
				select id, timer_id, row_number() over (order by scheduled_time) as turn
				from timer_entry
				where ${takeTurns} and ${isDue()} and ${owner()} = due_owners.owner
				order by scheduled_time
				limit ${limit * 2}
			) entry
			order by turn, place
			limit ${limit * 2}
		), due_entries as materialized (
			select
				timer_entry.id,
				timer_entry.timer_id,
				${owner()} as owner,
				candidates.turn,
				candidates.place,
				${activeScopeSql(
					sql`(select timer.organization_id from timer where timer.id = timer_entry.timer_id)`,
					sql`timer_entry.source_project_id`,
				)} as active
			from timer_entry
			join candidates
				on candidates.id = timer_entry.id
				and candidates.timer_id = timer_entry.timer_id
			-- Checked again on the locked row: another broker may have claimed it.
			where ${isDue()}
			order by candidates.turn, candidates.place
			for update of timer_entry skip locked
			limit ${limit}
		), cancelled as (
			update timer_entry
			set status = ${TimerEntryStatus.CANCELLED}
			from due_entries
			where timer_entry.id = due_entries.id
				and timer_entry.timer_id = due_entries.timer_id
				and not due_entries.active
		), claimed as (
			update timer_entry
			-- To the millisecond, so that the broker can compare it.
			set claimed_at = date_trunc('milliseconds', now())
			from due_entries
			where timer_entry.id = due_entries.id
				and timer_entry.timer_id = due_entries.timer_id
				and due_entries.active
		)
		select id, timer_id as "timerId", owner, active
		from due_entries
		order by turn, place
	`);

	const entries = result.rows as unknown as (ClaimedTimerEntry & {
		owner: string;
		active: boolean;
	})[];
	lastOwner = entries.at(-1)?.owner ?? lastOwner;
	return entries
		.filter(({ active }) => active)
		.map(({ id, timerId }) => ({ id, timerId }));
}

export async function pollTimerEntries(): Promise<void> {
	if (isShuttingDown) {
		return;
	}

	const claimedEntries = await claimDueTimerEntries();

	if (claimedEntries.length === 0) {
		return;
	}

	const pendingEntries = await db.query.timerEntry.findMany({
		where: {
			OR: claimedEntries.map(({ id, timerId }) => ({ id, timerId })),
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
