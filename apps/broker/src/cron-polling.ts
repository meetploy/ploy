import { sql } from "drizzle-orm";

import {
	and,
	CronExecutionStatus,
	db,
	eq,
	lt,
	OrganizationStatus,
	ProjectStatus,
	tables,
} from "@meetploy/db";
import {
	runBackgroundTask,
	recordPlatformOperation,
} from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import {
	mostRecentTick,
	parseCronExpression,
	usageLimitsEnforced,
	type CronField,
} from "@meetploy/shared";
import { startPollingLoop, triggerCronBinding } from "@meetploy/tools";

import { jobConcurrency } from "./admission.js";
import { InFlightWork, type StopPolling } from "./in-flight.js";
import { measureBrokerPoll } from "./poll-metrics.js";

// A run whose broker stops mid-flight (deploy, crash) never records its outcome
// and would read as running forever. No run legitimately lasts this long.
export const ABANDONED_CRON_RUN_MS = 60 * 60 * 1000;
const ABANDONED_CRON_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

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

// Bindings with a run in flight, and how many runs each project has in flight.
// A run that outlasts its schedule makes the next tick wait for it instead of
// stacking a second run of the same binding on the project's handler pod. This
// covers the runs of this process; findOtherBrokersRuns adds those of a second
// broker while one takes over from another.
const runningBindings = new Set<string>();
const runningByProject = new Map<string, number>();
const runs = new InFlightWork();

/**
 * How long a run that another broker started holds its binding here, counted
 * from the later of its start and this process's start. It covers the time two
 * brokers run side by side, up to the end of the old one's shutdown. It is
 * bounded because a broker that died leaves its runs recorded as running, and
 * those must not hold back the schedule until they are swept.
 */
const OTHER_BROKER_RUN_HOLD_MS = 2 * 60 * 1000;
const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000;

/**
 * The bindings whose latest claimed tick is still recorded as running although
 * this process does not run it, so another broker does. Runs triggered by hand
 * are not for a claimed tick and never count.
 */
export async function findOtherBrokersRuns<
	T extends { id: string; lastTriggeredTick: number | null },
>(
	bindings: T[],
	now = Date.now(),
	processStartedAt = PROCESS_STARTED_AT,
): Promise<T[]> {
	const holdStart = now - OTHER_BROKER_RUN_HOLD_MS;
	const running = await db.query.cronExecution.findMany({
		where: {
			status: CronExecutionStatus.RUNNING,
			triggeredAt: {
				gt: new Date(
					processStartedAt > holdStart
						? now - ABANDONED_CRON_RUN_MS
						: holdStart,
				),
			},
		},
		columns: { projectCronBindingId: true, scheduledTime: true },
	});
	const runningTicks = new Set(
		running.map(
			(run) =>
				`${run.projectCronBindingId ?? ""}@${String(run.scheduledTime.getTime())}`,
		),
	);
	return bindings.filter(
		({ id, lastTriggeredTick }) =>
			lastTriggeredTick !== null &&
			!runningBindings.has(id) &&
			runningTicks.has(`${id}@${String(lastTriggeredTick * 1000)}`),
	);
}

/** Whether a due tick of `binding` may fire now, given the runs in flight. */
export function admitCronRun(
	binding: { id: string; projectId: string },
	cap: number,
	reservedByProject: Map<string, number> = new Map(),
): boolean {
	if (runningBindings.has(binding.id)) {
		return false;
	}
	const running =
		(runningByProject.get(binding.projectId) ?? 0) +
		(reservedByProject.get(binding.projectId) ?? 0);
	return running < cap;
}

/** Tracks a run of `binding` until `run` settles. */
export async function trackCronRun<T>(
	binding: { id: string; projectId: string },
	run: () => Promise<T>,
): Promise<T> {
	runningBindings.add(binding.id);
	runningByProject.set(
		binding.projectId,
		(runningByProject.get(binding.projectId) ?? 0) + 1,
	);
	try {
		return await run();
	} finally {
		runningBindings.delete(binding.id);
		const remaining = (runningByProject.get(binding.projectId) ?? 1) - 1;
		if (remaining > 0) {
			runningByProject.set(binding.projectId, remaining);
		} else {
			runningByProject.delete(binding.projectId);
		}
	}
}

/**
 * Atomically claim every due tick in a single statement.
 *
 * The compare-and-swap on `lastTriggeredTick` is what prevents duplicate
 * triggers across broker instances and polling cycles: only rows whose tick is
 * actually advanced are returned, and only those fire. Doing this one statement
 * per binding meant a transaction — and so a WAL flush — per binding per
 * second, which dominated the poller's cost.
 *
 * Returns the ids that this caller won.
 */
export async function claimDueTicks(
	due: { binding: { id: string }; tickSecond: number }[],
): Promise<Set<string>> {
	if (due.length === 0) {
		return new Set();
	}

	const values = sql.join(
		due.map(
			({ binding, tickSecond }) =>
				sql`(${binding.id}::text, ${tickSecond}::bigint)`,
		),
		sql`, `,
	);

	const claimed = await db.execute(sql`
		update project_cron_binding as pcb
		set last_triggered_tick = v.tick, updated_at = now()
		from (values ${values}) as v(id, tick)
		where pcb.id = v.id
			and (pcb.last_triggered_tick is null or pcb.last_triggered_tick < v.tick)
		returning pcb.id
	`);

	return new Set(
		(claimed.rows as unknown as { id: string }[]).map((row) => row.id),
	);
}

/**
 * Deleting a project or organization only soft-deletes it, so its bindings stay
 * until cleanup hard-deletes them. They must stop firing immediately.
 */
export async function findActiveCronBindings() {
	return await db.query.projectCronBinding.findMany({
		where: {
			project: {
				status: ProjectStatus.ACTIVE,
				organization: {
					status: OrganizationStatus.ACTIVE,
					...(usageLimitsEnforced(process.env)
						? { usageLimitedAt: { isNull: true } }
						: {}),
				},
			},
		},
		with: {
			project: {
				columns: {},
				with: { organization: { columns: { plan: true } } },
			},
		},
	});
}

async function pollCronBindings(otherBrokers = false): Promise<void> {
	const now = new Date();

	const bindings = await findActiveCronBindings();

	// Ticks that are due this cycle, claimed together below. Claiming them one
	// statement at a time meant one transaction — and so one WAL flush — per
	// binding per second, which dominated the poller's cost.
	const due: {
		binding: (typeof bindings)[number];
		tick: Date;
		tickSecond: number;
	}[] = [];
	// Runs this poll is about to start, per project, so several bindings of one
	// project that come due together still respect its cap.
	const reservedByProject = new Map<string, number>();
	const heldElsewhere = new Set<string>();
	if (otherBrokers) {
		for (const { id, projectId } of await findOtherBrokersRuns(bindings)) {
			heldElsewhere.add(id);
			reservedByProject.set(
				projectId,
				(reservedByProject.get(projectId) ?? 0) + 1,
			);
		}
	}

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

		// The tick stays unclaimed, so it fires on a later poll if the run in
		// flight finishes inside the lookback window; otherwise it is skipped.
		const cap = jobConcurrency("cron", binding.project?.organization?.plan);
		if (
			heldElsewhere.has(binding.id) ||
			!admitCronRun(binding, cap, reservedByProject)
		) {
			continue;
		}
		reservedByProject.set(
			binding.projectId,
			(reservedByProject.get(binding.projectId) ?? 0) + 1,
		);

		due.push({ binding, tick, tickSecond });
	}

	if (due.length === 0 || isShuttingDown) {
		return;
	}

	// A claimed tick always fires, even when the shutdown starts during the
	// claim: no broker fires it again.
	const claimedIds = await claimDueTicks(due);

	for (const { binding, tick } of due) {
		if (!claimedIds.has(binding.id)) {
			continue;
		}

		const { project: _project, ...row } = binding;
		runs.track(
			trackCronRun(binding, () =>
				triggerCronBinding(row, { scheduledTime: tick }),
			).catch((err) => {
				logger.error("Unexpected cron trigger error", {
					bindingId: binding.id,
					err: err instanceof Error ? err : new Error(String(err)),
				});
			}),
		);
	}
}

/**
 * `otherBrokers` is set where a new broker starts before the old one stops: a
 * run of either then also holds its binding, and its project's slot, in the
 * other.
 */
export function startCronPolling({
	otherBrokers = false,
}: { otherBrokers?: boolean } = {}): StopPolling {
	const loop = startPollingLoop({
		name: "cron-bindings",
		intervalMs: CRON_POLL_INTERVAL_MS,
		poll: () =>
			runBackgroundTask(
				{ serviceName: "ploy-broker", action: "poll-cron-bindings" },
				() =>
					measureBrokerPoll("cron_poll", () => pollCronBindings(otherBrokers)),
			),
	});
	const sweep = startPollingLoop({
		name: "abandoned-cron-runs",
		intervalMs: ABANDONED_CRON_SWEEP_INTERVAL_MS,
		runImmediately: true,
		poll: () =>
			runBackgroundTask(
				{ serviceName: "ploy-broker", action: "fail-abandoned-cron-runs" },
				async () => {
					await failAbandonedCronRuns();
				},
			),
	});

	return async ({ waitForWork = false } = {}) => {
		isShuttingDown = true;
		await Promise.all([loop.stop(), sweep.stop()]);
		if (waitForWork) {
			await runs.settled();
		}
	};
}

/** Marks abandoned running executions as failed. Late completions cannot overwrite this terminal outcome or count it again. */
export async function failAbandonedCronRuns(now = new Date()): Promise<number> {
	const abandoned = await db
		.update(tables.cronExecution)
		.set({
			status: CronExecutionStatus.FAILED,
			completedAt: now,
			errorMessage: "Abandoned: the run never reported an outcome",
		})
		.where(
			and(
				eq(tables.cronExecution.status, CronExecutionStatus.RUNNING),
				lt(
					tables.cronExecution.triggeredAt,
					new Date(now.getTime() - ABANDONED_CRON_RUN_MS),
				),
			),
		)
		.returning({ id: tables.cronExecution.id });
	for (let i = 0; i < abandoned.length; i++) {
		recordPlatformOperation("cron", "failure");
		recordPlatformOperation("cron_attempt", "failure");
	}
	if (abandoned.length > 0) {
		logger.warn("Marked abandoned cron runs as failed", {
			count: abandoned.length,
		});
	}
	return abandoned.length;
}
