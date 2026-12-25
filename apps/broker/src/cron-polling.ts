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
	CRON_RUN_LIMIT_MS,
	mostRecentTick,
	nextTick,
	parseCronExpression,
	usageLimitsEnforced,
	type CronField,
} from "@meetploy/shared";
import {
	cronFailure,
	deliverCronRun,
	insertProjectFailure,
	startPollingLoop,
} from "@meetploy/tools";

import { jobConcurrency } from "./admission.js";
import { withRenewedClaim } from "./claim-renewal.js";
import { InFlightWork, type StopPolling } from "./in-flight.js";
import { PROCESS_STARTED_AT, type PollingOptions } from "./other-brokers.js";
import { measureBrokerPoll } from "./poll-metrics.js";

// A run whose broker stops mid-flight (deploy, crash) never records its outcome
// and would read as running forever. A live broker records a run that reaches
// its limit itself, so the sweep starts a little later.
export const ABANDONED_CRON_RUN_MS = CRON_RUN_LIMIT_MS + 5 * 60 * 1000;
/**
 * An older run is marked without a report: the first sweep after a long outage
 * must not alert on runs that nobody can act on any more.
 */
const REPORTED_CRON_RUN_AGE_MS = 24 * 60 * 60 * 1000;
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
 * from the last time that broker renewed it, or from this process's start if
 * that is later: a broker of an earlier version renews nothing. It is bounded
 * because a broker that died leaves its runs recorded as running, and those must
 * not hold back the schedule until they are swept.
 */
const OTHER_BROKER_RUN_HOLD_MS = 2 * 60 * 1000;
const CRON_CLAIM_RENEWAL_MS = 20 * 1000;

const isHeldByOtherBroker = (binding: typeof tables.projectCronBinding) =>
	sql`${binding.updatedAt} > NOW() - MAKE_INTERVAL(secs => ${OTHER_BROKER_RUN_HOLD_MS / 1000})`;

/**
 * The bindings whose latest claimed tick is still recorded as running although
 * this process does not run it, so another broker does. Runs triggered by hand
 * are not for a claimed tick and never count.
 */
export async function findOtherBrokersRuns(
	now = Date.now(),
	processStartedAt = PROCESS_STARTED_AT,
	tx: Pick<typeof db, "query"> = db,
): Promise<{ id: string; projectId: string }[]> {
	const running = await tx.query.cronExecution.findMany({
		where: {
			status: CronExecutionStatus.RUNNING,
			triggeredAt: { gt: new Date(now - ABANDONED_CRON_RUN_MS) },
		},
		columns: { projectCronBindingId: true, scheduledTime: true },
	});
	const runningTicks = new Set(
		running.map(
			(run) =>
				`${run.projectCronBindingId ?? ""}@${String(run.scheduledTime.getTime())}`,
		),
	);
	const bindingIds = new Set(
		running.flatMap((run) => run.projectCronBindingId ?? []),
	);
	if (bindingIds.size === 0) {
		return [];
	}
	const bindings = await tx.query.projectCronBinding.findMany({
		where: {
			id: { in: [...bindingIds] },
			...(processStartedAt > now - OTHER_BROKER_RUN_HOLD_MS
				? {}
				: { RAW: isHeldByOtherBroker }),
		},
		columns: { id: true, projectId: true, lastTriggeredTick: true },
	});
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
	tx: Pick<typeof db, "execute"> = db,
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

	const claimed = await tx.execute(sql`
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
				columns: { deploymentUrl: true },
				with: { organization: { columns: { plan: true } } },
			},
		},
	});
}

interface DueCron {
	binding: Awaited<ReturnType<typeof findActiveCronBindings>>[number];
	tick: Date;
	tickSecond: number;
}

/**
 * Claims the due ticks that may fire now and records their runs. Both happen in
 * one transaction, so another broker that sees a tick claimed also sees its run.
 * With `otherBrokers` the brokers take turns, as each has to count the runs that
 * the other one has just claimed.
 */
export async function claimCronRuns(
	due: DueCron[],
	otherBrokers: boolean,
): Promise<
	(DueCron & { execution: typeof tables.cronExecution.$inferSelect })[]
> {
	return await db.transaction(async (tx) => {
		// Runs this claim is about to start, per project, so several bindings of
		// one project that come due together still respect its cap.
		const reservedByProject = new Map<string, number>();
		const heldElsewhere = new Set<string>();
		const reserve = (projectId: string) =>
			reservedByProject.set(
				projectId,
				(reservedByProject.get(projectId) ?? 0) + 1,
			);
		if (otherBrokers) {
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtextextended('broker-cron-claim', 0))`,
			);
			for (const { id, projectId } of await findOtherBrokersRuns(
				undefined,
				undefined,
				tx,
			)) {
				heldElsewhere.add(id);
				reserve(projectId);
			}
		}
		if (isShuttingDown) {
			return [];
		}

		// A tick that is not admitted stays unclaimed, so it fires on a later poll
		// if the run in flight finishes inside the lookback window; otherwise it is
		// skipped.
		// The trigger that ran longest ago goes first: one that hangs whenever it
		// runs must not take the only slot of its project again and again.
		const byLastRun = [...due].sort(
			(a, b) =>
				(a.binding.lastTriggeredTick ?? 0) - (b.binding.lastTriggeredTick ?? 0),
		);
		const admitted = byLastRun.filter(({ binding }) => {
			const cap = jobConcurrency("cron", binding.project?.organization?.plan);
			if (
				heldElsewhere.has(binding.id) ||
				!admitCronRun(binding, cap, reservedByProject)
			) {
				return false;
			}
			reserve(binding.projectId);
			return true;
		});
		const claimedIds = await claimDueTicks(admitted, tx);
		const claimed = new Map(
			admitted
				.filter(({ binding }) => claimedIds.has(binding.id))
				.map((run) => [run.binding.id, run]),
		);
		if (claimed.size === 0) {
			return [];
		}
		const executions = await tx
			.insert(tables.cronExecution)
			.values(
				[...claimed.values()].map(({ binding, tick }) => ({
					projectCronBindingId: binding.id,
					bindingName: binding.bindingName,
					cronExpression: binding.cronExpression,
					deploymentHost: binding.project?.deploymentUrl,
					scheduledTime: tick,
					triggeredAt: new Date(),
					status: CronExecutionStatus.RUNNING,
				})),
			)
			.returning();
		return executions.flatMap((execution) => {
			const run = claimed.get(execution.projectCronBindingId ?? "");
			return run ? [{ ...run, execution }] : [];
		});
	});
}

/** Delivers a claimed run and renews its claim, `updated_at`, until it ends. */
export async function deliverClaimedRun({
	binding,
	tick,
	tickSecond,
	execution,
}: Awaited<ReturnType<typeof claimCronRuns>>[number]) {
	const { project, ...row } = binding;
	return await withRenewedClaim(
		CRON_CLAIM_RENEWAL_MS,
		async () =>
			await db
				.update(tables.projectCronBinding)
				.set({ updatedAt: sql`NOW()` })
				.where(
					and(
						eq(tables.projectCronBinding.id, binding.id),
						eq(tables.projectCronBinding.lastTriggeredTick, tickSecond),
					),
				),
		() =>
			deliverCronRun(row, execution, {
				deploymentHost: project?.deploymentUrl ?? "",
				scheduledTime: tick,
				plan: project?.organization?.plan,
			}),
	);
}

async function pollCronBindings(otherBrokers: boolean): Promise<void> {
	const now = new Date();

	const bindings = await findActiveCronBindings();

	// Ticks that are due this cycle, claimed together below. Claiming them one
	// statement at a time meant one transaction — and so one WAL flush — per
	// binding per second, which dominated the poller's cost.
	const due: DueCron[] = [];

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

		due.push({ binding, tick, tickSecond });
	}

	if (due.length === 0) {
		return;
	}

	// A claimed tick always fires, even when the shutdown starts during the
	// claim: no broker fires it again.
	const claimed = await claimCronRuns(due, otherBrokers);

	for (const run of claimed) {
		const { binding } = run;
		runs.track(
			trackCronRun(binding, () => deliverClaimedRun(run)).catch((err) => {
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
}: PollingOptions = {}): StopPolling {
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

/** The next time comes early, because an alert email shortens a long error. */
function cutOffReport(
	cronExpression: string,
	scheduledTime: Date,
	now: Date,
): string {
	let next: Date | null = null;
	try {
		next = nextTick(parseCronExpression(cronExpression), now);
	} catch {
		// An expression that cannot be parsed never comes due.
	}
	return [
		"Cut off, most likely by a Ploy release or restart.",
		next
			? `The job runs again at its next scheduled time, ${utcTime(next)}.`
			: "Its schedule has no next time.",
		`The run of ${utcTime(scheduledTime)} is not started again, and whether it finished is not known.`,
	].join(" ");
}

/** `2026-03-10 03:00 UTC`, with seconds only if there are any. */
function utcTime(date: Date): string {
	const [day, time] = date.toISOString().split("T");
	return `${day} ${time.slice(0, date.getUTCSeconds() ? 8 : 5)} UTC`;
}

/**
 * Marks abandoned running executions as failed, and logs the failure of those
 * that are recent, which is what error alerts are sent from. Late completions
 * cannot overwrite this terminal outcome or count it again.
 */
export async function failAbandonedCronRuns(now = new Date()): Promise<number> {
	const { status, triggeredAt } = tables.cronExecution;
	const outcome = {
		status: CronExecutionStatus.FAILED,
		completedAt: now,
		errorMessage:
			"Cut off, most likely by a Ploy release or restart. Whether the run ended is not known. It is not started again; the trigger goes on at its next scheduled time.",
	};
	const unreportedBefore = new Date(now.getTime() - REPORTED_CRON_RUN_AGE_MS);
	const unreported = await db
		.update(tables.cronExecution)
		.set(outcome)
		.where(
			and(
				eq(status, CronExecutionStatus.RUNNING),
				lt(triggeredAt, unreportedBefore),
			),
		)
		.returning({ id: tables.cronExecution.id });
	let abandoned = unreported.length;

	const recent = await db.query.cronExecution.findMany({
		where: {
			status: CronExecutionStatus.RUNNING,
			triggeredAt: {
				gte: unreportedBefore,
				lt: new Date(now.getTime() - ABANDONED_CRON_RUN_MS),
			},
		},
		with: {
			binding: {
				with: {
					project: {
						columns: { status: true },
						with: { organization: { columns: { status: true } } },
					},
				},
			},
		},
	});
	for (const { binding, ...run } of recent) {
		// One transaction, so that neither a second broker nor a restart in
		// between can report a run twice or not at all.
		const isMarked = await db.transaction(async (tx) => {
			const marked = await tx
				.update(tables.cronExecution)
				.set(outcome)
				.where(
					and(
						eq(tables.cronExecution.id, run.id),
						eq(status, CronExecutionStatus.RUNNING),
					),
				)
				.returning({ id: tables.cronExecution.id });
			if (
				marked.length > 0 &&
				binding?.project?.status === ProjectStatus.ACTIVE &&
				binding.project.organization?.status === OrganizationStatus.ACTIVE
			) {
				const report = cutOffReport(
					binding.cronExpression,
					run.scheduledTime,
					now,
				);
				await insertProjectFailure(
					{ ...cronFailure(binding, run, report), occurrence: run.id },
					tx,
				);
			}
			return marked.length > 0;
		});
		abandoned += isMarked ? 1 : 0;
	}

	for (let i = 0; i < abandoned; i++) {
		recordPlatformOperation("cron", "failure");
		recordPlatformOperation("cron_attempt", "failure");
	}
	if (abandoned > 0) {
		logger.warn("Marked abandoned cron runs as failed", { count: abandoned });
	}
	return abandoned;
}
