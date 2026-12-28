import dns from "node:dns";

import { sql } from "drizzle-orm";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	CronExecutionStatus,
	db,
	eq,
	MessageStatus,
	tables,
	WorkflowExecutionStatus,
	WorkflowStepExecutionStatus,
} from "@meetploy/db";
import { WORKFLOW_DISPATCH_HEADER } from "@meetploy/shared";

import {
	type Broker,
	call,
	createScope,
	type HandlerCall,
	CUT_OFF,
	killBrokers,
	type Services,
	startBroker,
	startServices,
	wait,
} from "./broker-process.test-helpers.js";
import {
	claimCronRuns,
	deliverClaimedRun,
	findActiveCronBindings,
	findOtherBrokersRuns,
} from "./cron-polling.js";
import { extractStepOutput, workflowRoutes } from "./routes/workflow.js";
import {
	processWorkflowExecution,
	recoverOrphanedRunningExecutions,
	recoverStalledWorkflows,
	releaseWorkflowExecutions,
	suspendExecution,
} from "./workflow-polling.js";

const DRAIN = { BROKER_DRAIN_SECONDS: "2" };
const scope = createScope("two-brokers");
const ids = (kind: string, count: number) =>
	Array.from({ length: count }, (_, index) => `two-${kind}-${String(index)}`);

function maxAtOnce(calls: HandlerCall[]): number {
	return Math.max(
		0,
		...calls.map(
			({ startedAt }) =>
				calls.filter(
					(other) =>
						other.startedAt <= startedAt &&
						(other.endedAt ?? Infinity) > startedAt,
				).length,
		),
	);
}

/** Claims of messages and cron runs that wait for a lock. */
async function waitingClaims() {
	// Not in the caller's transaction, which would see the same state every time.
	const { rows } = await db.execute(sql`
		select query from pg_stat_activity
		where datname = current_database()
			and wait_event_type = 'Lock'
			and (
				query like '%pending_pair%'
				or query ilike 'insert into "cron_execution"%'
			)
	`);
	return rows;
}

/** Stops a broker and returns once it has begun to shut down. */
async function stop(broker: Broker): Promise<void> {
	broker.kill();
	await vi.waitFor(
		() => expect(broker.output()).toContain("SIGTERM received"),
		{ timeout: 5_000 },
	);
}

describe("two brokers on one database", () => {
	let services: Services;

	const callsOf = (kind: HandlerCall["kind"]) =>
		services.calls.filter((entry) => entry.kind === kind);

	beforeAll(async () => {
		services = await startServices(scope.deploymentHost);
	});

	beforeEach(async () => {
		services.calls.length = 0;
		services.respond = async () => ({ success: true });
		await scope.create();
	});

	afterEach(async () => {
		await killBrokers();
		await scope.remove();
	});

	afterAll(() => services.close());

	test("start each cron tick, message, timer and workflow once", async () => {
		await Promise.all([
			startBroker(services, DRAIN),
			startBroker(services, DRAIN),
		]);
		await scope.addCron("two-cron", "* * * * * *");
		for (let round = 0; round < 5; round++) {
			await scope.addMessages(ids(`message-${String(round)}`, 20));
			await scope.addTimers(ids(`timer-${String(round)}`, 20));
			await scope.addWorkflows(ids(`workflow-${String(round)}`, 5));
			await wait(500);
		}
		await vi.waitFor(
			() => {
				expect(callsOf("queue").length).toBeGreaterThanOrEqual(100);
				expect(callsOf("timer").length).toBeGreaterThanOrEqual(100);
				expect(callsOf("workflow").length).toBeGreaterThanOrEqual(25);
				expect(callsOf("cron").length).toBeGreaterThanOrEqual(5);
			},
			{ timeout: 15_000 },
		);

		for (const kind of ["queue", "timer", "workflow"] as const) {
			const seen = callsOf(kind).map(({ id }) => id);
			expect(new Set(seen).size).toBe(seen.length);
		}
		const runs = await db.query.cronExecution.findMany({
			where: { projectCronBindingId: "two-cron" },
			columns: { scheduledTime: true },
		});
		const ticks = runs.map(({ scheduledTime }) => scheduledTime.getTime());
		expect(new Set(ticks).size).toBe(ticks.length);
	});

	test("keep a project's queue and workflow limits together", async () => {
		services.respond = async (entry) => {
			await wait(700);
			entry.endedAt = Date.now();
			if (entry.kind === "workflow") {
				await db
					.update(tables.workflowExecution)
					.set({ status: WorkflowExecutionStatus.COMPLETED })
					.where(eq(tables.workflowExecution.id, entry.id));
			}
			return { success: true };
		};
		const limits = {
			...DRAIN,
			WORKER_JOB_CONCURRENCY_QUEUE_ENTERPRISE: "3",
			WORKER_JOB_CONCURRENCY_WORKFLOW_ENTERPRISE: "3",
		};
		await Promise.all([
			startBroker(services, limits),
			startBroker(services, limits),
		]);
		await scope.addMessages(ids("message", 12));
		await scope.addWorkflows(ids("workflow", 12));
		await vi.waitFor(
			() => {
				expect(callsOf("queue")).toHaveLength(12);
				expect(callsOf("workflow")).toHaveLength(12);
			},
			{ timeout: 20_000 },
		);

		expect(maxAtOnce(callsOf("queue"))).toBeLessThanOrEqual(3);
		expect(maxAtOnce(callsOf("workflow"))).toBeLessThanOrEqual(3);
	});

	test("a cron does not overlap with itself while one takes over", async () => {
		const old = await startBroker(services, DRAIN);
		services.respond = async () => {
			await wait(3_500);
			return { success: true };
		};
		await scope.addCron("two-cron", "* * * * * *");
		await vi.waitFor(() => expect(callsOf("cron")).toHaveLength(1), {
			timeout: 5_000,
		});

		await startBroker(services, DRAIN);
		old.kill();
		expect((await old.exited).code).toBe(0);
		await vi.waitFor(
			() => expect(callsOf("cron").length).toBeGreaterThanOrEqual(3),
			{ timeout: 20_000 },
		);

		expect(maxAtOnce(callsOf("cron"))).toBe(1);
	});

	test("the old one still sends what it claimed as it was stopped", async () => {
		const old = await startBroker(services, DRAIN);
		await db.transaction(async (tx) => {
			// Holds up the claims, which read the organization's state.
			await tx.execute(sql`lock table organization in access exclusive mode`);
			await scope.addMessages(["two-claimed"]);
			await scope.addTimers(["two-claimed"]);
			await wait(1_000);
			old.kill();
			await wait(300);
		});
		expect((await old.exited).code).toBe(0);

		const message = await db.query.queueMessage.findFirst({
			where: { id: "two-claimed" },
		});
		expect(message?.status).toBe("acknowledged");
		const timer = await db.query.timerEntry.findFirst({
			where: { id: "two-claimed", timerId: scope.timerId },
		});
		expect(timer?.status).toBe("fired");
	});

	test("keep a project's cron limit together", async () => {
		services.respond = async () => {
			await wait(1_500);
			return { success: true };
		};
		const limit = { ...DRAIN, WORKER_JOB_CONCURRENCY_CRON_ENTERPRISE: "2" };
		await Promise.all([
			startBroker(services, limit),
			startBroker(services, limit),
		]);
		await db.transaction(async (tx) => {
			// Holds up the recording of runs, but not the reading of them.
			await tx.execute(sql`lock table cron_execution in exclusive mode`);
			for (const id of ids("cron", 8)) {
				await scope.addCron(id, "* * * * * *");
			}
			await wait(3_000);
		});
		await vi.waitFor(
			() => expect(callsOf("cron").length).toBeGreaterThanOrEqual(6),
			{ timeout: 15_000 },
		);

		expect(maxAtOnce(callsOf("cron"))).toBe(2);
	});

	test("the old one claims nothing in the poll it was stopped in", async () => {
		const old = await startBroker(services, DRAIN);
		await scope.addCron("two-unclaimed", "* * * * * *");
		await vi.waitFor(() => expect(callsOf("cron")).toHaveLength(1), {
			timeout: 5_000,
		});
		let stopped = false;
		while (!stopped) {
			await db.transaction(async (tx) => {
				// Holds up what a poll does before it claims.
				await tx.execute(
					sql`lock table queue_message, cron_execution in access exclusive mode`,
				);
				await wait(1_500);
				// A claim under way is completed, so wait for a poll before that.
				if ((await waitingClaims()).length > 0) {
					return;
				}
				await tx.insert(tables.queueMessage).values({
					id: "two-unclaimed",
					queueId: scope.queueId,
					sourceProjectId: scope.projectId,
					deploymentHost: scope.deploymentHost,
					payload: {},
				});
				services.calls.length = 0;
				await stop(old);
				stopped = true;
			});
		}
		expect((await old.exited).code).toBe(0);

		expect(services.calls).toEqual([]);
		const message = await db.query.queueMessage.findFirst({
			where: { id: "two-unclaimed" },
		});
		expect(message?.status).toBe(MessageStatus.PENDING);
	});

	test("a message the old one is claiming when stopped is delivered once", async () => {
		services.respond = async () => {
			await wait(2_500);
			return { success: true };
		};
		const old = await startBroker(services, DRAIN);
		await db.transaction(async (tx) => {
			// Of the steps of a queue poll, only the claim reads this table.
			await tx.execute(sql`lock table organization in access exclusive mode`);
			await tx.insert(tables.queueMessage).values({
				id: "two-claiming",
				queueId: scope.queueId,
				sourceProjectId: scope.projectId,
				deploymentHost: scope.deploymentHost,
				payload: {},
				// A claim takes only what was visible when it began.
				visibleAt: new Date(0),
			});
			await vi.waitFor(
				async () => expect(await waitingClaims()).not.toEqual([]),
				{ timeout: 5_000 },
			);
			await stop(old);
		});
		await startBroker(services, DRAIN);
		expect((await old.exited).code).toBe(0);
		await wait(1_000);

		expect(callsOf("queue").map(({ id }) => id)).toEqual(["two-claiming"]);
		const message = await db.query.queueMessage.findFirst({
			where: { id: "two-claiming" },
		});
		expect(message).toMatchObject({
			status: MessageStatus.ACKNOWLEDGED,
			attempt: 1,
		});
	});

	test.each([
		["with a running step", null],
		["dispatched again", new Date(1_700_000_000_000)],
	])("the old one does not hand back a workflow %s", async (_name, again) => {
		const old = await startBroker(services, DRAIN);
		services.respond = async ({ id }) => {
			if (again) {
				await db
					.update(tables.workflowExecution)
					.set({ dispatchedAt: again })
					.where(eq(tables.workflowExecution.id, id));
			} else {
				await call(`${old.url}/workflow/step/start`, {
					executionId: id,
					stepName: "one",
					stepIndex: 0,
				});
			}
			return 503;
		};
		await scope.addWorkflows(["two-retry"]);
		await vi.waitFor(
			() => expect(callsOf("workflow")[0]?.endedAt).toBeDefined(),
			{ timeout: 5_000 },
		);
		old.kill();
		await old.exited;

		const row = await db.query.workflowExecution.findFirst({
			where: { id: "two-retry" },
		});
		expect(row?.status).toBe(WorkflowExecutionStatus.RUNNING);
		expect(callsOf("workflow")).toHaveLength(1);
	});

	test("a step that outlasts the shutdown is not started again", async () => {
		const old = await startBroker(services, { BROKER_DRAIN_SECONDS: "1" });
		services.respond = async () => await new Promise(() => undefined);
		await scope.addWorkflows(["two-long"]);
		await vi.waitFor(() => expect(callsOf("workflow")).toHaveLength(1), {
			timeout: 5_000,
		});
		const step = { executionId: "two-long", stepName: "one", stepIndex: 0 };
		await call(`${old.url}/workflow/step/start`, step);
		old.kill();
		const next = await startBroker(services, DRAIN);
		const exit = await old.exited;
		await wait(2_000);

		expect(exit).toMatchObject({ code: 0, signal: null });
		expect(exit.durationMs).toBeGreaterThanOrEqual(31_000);
		expect(exit.durationMs).toBeLessThan(36_000);
		expect(callsOf("workflow")).toHaveLength(1);
		const read = async () =>
			await db.query.workflowExecution.findFirst({
				where: { id: "two-long" },
				with: { stepExecutions: true },
			});
		expect(await read()).toMatchObject({
			status: WorkflowExecutionStatus.RUNNING,
			stepExecutions: [{ status: WorkflowStepExecutionStatus.RUNNING }],
		});

		// The step ends after all, and the next broker takes its result.
		await call(`${next.url}/workflow/step/complete`, { ...step, output: 1 });
		expect((await read())?.stepExecutions[0].status).toBe(
			WorkflowStepExecutionStatus.COMPLETED,
		);
	}, 60_000);

	test("a workflow busy outside its steps can go on to its next one", async () => {
		const broker = await startBroker(services, {
			WORKFLOW_ORPHANED_RUNNING_TIMEOUT_S: "1",
		});
		let answer = 0;
		services.respond = async (entry) => {
			await wait(3_000);
			const row = await db.query.workflowExecution.findFirst({
				where: { id: entry.id },
			});
			answer = await fetch(`${broker.url}/workflow/step/start`, {
				method: "POST",
				headers: { [WORKFLOW_DISPATCH_HEADER]: entry.dispatch },
				body: JSON.stringify({
					executionId: entry.id,
					stepName: "one",
					stepIndex: 0,
				}),
			}).then(({ status }) => status);
			expect(row?.status).toBe(WorkflowExecutionStatus.RUNNING);
			return { success: true };
		};
		await scope.addWorkflows(["two-busy-alone"]);
		await vi.waitFor(() => expect(answer).toBe(200), { timeout: 10_000 });

		expect(callsOf("workflow")).toHaveLength(1);
	});

	test("a workflow busy outside its steps is not started again", async () => {
		services.respond = async (entry) => {
			await wait(5_000);
			await call(`${brokers[0].url}/workflow/complete`, {
				executionId: entry.id,
				output: null,
			});
			return { success: true };
		};
		const limit = { ...DRAIN, WORKFLOW_ORPHANED_RUNNING_TIMEOUT_S: "1" };
		const brokers = await Promise.all([
			startBroker(services, limit),
			startBroker(services, limit),
		]);
		await scope.addWorkflows(["two-busy"]);
		await vi.waitFor(
			() => expect(callsOf("workflow")[0]?.endedAt).toBeDefined(),
			{ timeout: 10_000 },
		);

		expect(callsOf("workflow")).toHaveLength(1);
	});

	test("a replaced dispatch is refused on the path that handlers call", async () => {
		const broker = await startBroker(services);
		services.respond = async () => await new Promise(() => undefined);
		await scope.addWorkflows(["two-path"]);
		await vi.waitFor(() => expect(callsOf("workflow")).toHaveLength(1), {
			timeout: 5_000,
		});
		const { dispatch } = callsOf("workflow")[0];
		const execution = await db.query.workflowExecution.findFirst({
			where: { id: "two-path" },
			columns: { dispatchedAt: true },
		});
		expect(dispatch).toBe(String(execution?.dispatchedAt?.getTime()));
		const start = async (sent: string) =>
			await fetch(
				`${broker.url}/runtime/${scope.organizationId}/${scope.projectId}/${scope.deploymentId}/workflow/${scope.workflowId}/two/step/start`,
				{
					method: "POST",
					headers: { [WORKFLOW_DISPATCH_HEADER]: sent },
					body: JSON.stringify({
						executionId: "two-path",
						stepName: "one",
						stepIndex: 0,
					}),
				},
			).then(({ status }) => status);

		expect(await start(String(Number(dispatch) - 1))).toBe(409);
		expect(await start(dispatch)).toBe(200);
	});

	test("a workflow handed back is run by the other broker", async () => {
		const old = await startBroker(services);
		services.respond = async () => 503;
		await scope.addWorkflows(["two-handed-back"]);
		await vi.waitFor(() => expect(callsOf("workflow")).toHaveLength(1), {
			timeout: 5_000,
		});
		old.kill();
		await old.exited;

		services.respond = async (entry) => {
			await call(`${next.url}/workflow/complete`, {
				executionId: entry.id,
				output: null,
			});
			return { success: true };
		};
		const next = await startBroker(services);
		await vi.waitFor(
			async () => {
				const row = await db.query.workflowExecution.findFirst({
					where: { id: "two-handed-back" },
				});
				expect(row?.status).toBe(WorkflowExecutionStatus.COMPLETED);
				// The broker has answered too, so stopping it cuts off no call.
				expect(callsOf("workflow").at(-1)?.endedAt).toBeDefined();
			},
			{ timeout: 5_000 },
		);
	});
});

describe("runs of another broker", () => {
	const TICK = 1_700_000_000;
	const NOW = Date.now();
	const MINUTE = 60_000;
	const binding = { id: "two-other-cron", projectId: scope.projectId };

	async function addRun(
		triggeredAgoMs: number,
		values: Partial<typeof tables.cronExecution.$inferInsert> = {},
	) {
		await db.insert(tables.cronExecution).values({
			projectCronBindingId: binding.id,
			bindingName: "other",
			cronExpression: "* * * * *",
			scheduledTime: new Date(TICK * 1000),
			triggeredAt: new Date(NOW - triggeredAgoMs),
			...values,
		});
	}

	beforeEach(async () => {
		await scope.create();
		await scope.addCron(binding.id, "* * * * *");
		await db
			.update(tables.projectCronBinding)
			.set({ lastTriggeredTick: TICK })
			.where(eq(tables.projectCronBinding.id, binding.id));
	});

	afterEach(async () => await scope.remove());

	const find = async (upMs: number) =>
		(await findOtherBrokersRuns(NOW, NOW - upMs)).filter(
			({ projectId }) => projectId === scope.projectId,
		);

	test.each([
		["started before this process, which is new", 30, 30, 1, true],
		["started before this process, whose broker is gone", 30, 30, 3, false],
		["started before this process and still renewed", 30, 1, 3, true],
		["started a moment ago beside this process", 1, 1, 60, true],
		["runs for an hour beside this process", 60, 1, 60, true],
		["started beside this process, whose broker is gone", 3, 3, 60, false],
	])("%s", async (_name, triggeredMinutes, renewedMinutes, upMinutes, held) => {
		await addRun(triggeredMinutes * MINUTE);
		await db
			.update(tables.projectCronBinding)
			.set({
				updatedAt: sql`NOW() - MAKE_INTERVAL(mins => ${renewedMinutes})`,
			})
			.where(eq(tables.projectCronBinding.id, binding.id));

		expect(await find(upMinutes * MINUTE)).toMatchObject(held ? [binding] : []);
	});

	test("are renewed until they end", async () => {
		const services = await startServices(scope.deploymentHost);
		vi.stubEnv("HANDLER_URL", services.url);
		let answer: () => void = () => undefined;
		const answered = new Promise<void>((resolve) => (answer = resolve));
		services.respond = async () => {
			await answered;
			return { success: true };
		};
		const due = (await findActiveCronBindings())
			.filter(({ id }) => id === binding.id)
			.map((row) => ({
				binding: row,
				tick: new Date(NOW),
				tickSecond: Math.floor(NOW / 1000),
			}));
		const [claimed] = await claimCronRuns(due, true);
		const renewedAt = async () =>
			(await db.query.projectCronBinding.findFirst({
				where: { id: binding.id },
			}))!.updatedAt.getTime();
		const claimedAt = await renewedAt();

		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			const run = deliverClaimedRun(claimed);
			await vi.waitFor(() => expect(services.calls).toHaveLength(1));
			await vi.advanceTimersByTimeAsync(20_000);
			await vi.waitFor(async () =>
				expect(await renewedAt()).toBeGreaterThan(claimedAt),
			);

			answer();
			await run;
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
			vi.unstubAllEnvs();
			services.close();
		}
	});

	test("are counted when both claim different crons at once", async () => {
		vi.stubEnv("WORKER_JOB_CONCURRENCY_CRON_ENTERPRISE", "2");
		const crons = ids("claim", 4);
		for (const id of crons) {
			await scope.addCron(id, "* * * * *");
		}
		const tickSecond = Math.floor(Date.now() / 1000) + 60;
		const bindings = await findActiveCronBindings();
		const due = (some: string[]) =>
			bindings
				.filter(({ id }) => some.includes(id))
				.map((row) => ({
					binding: row,
					tick: new Date(tickSecond * 1000),
					tickSecond,
				}));

		const claims: ReturnType<typeof claimCronRuns>[] = [];
		await db.transaction(async (tx) => {
			await tx.execute(sql`lock table cron_execution in exclusive mode`);
			claims.push(claimCronRuns(due(crons.slice(0, 2)), true));
			claims.push(claimCronRuns(due(crons.slice(2)), true));
			await wait(500);
		});
		const claimed = (await Promise.all(claims)).flat();
		vi.unstubAllEnvs();

		expect(claimed).toHaveLength(2);
	});

	test("ignores finished runs and runs triggered by hand", async () => {
		await addRun(1_000, { status: CronExecutionStatus.COMPLETED });
		await addRun(1_000, { scheduledTime: new Date(TICK * 1000 + 123) });

		expect(await find(0)).toEqual([]);
	});
});

describe("recovery beside another broker", () => {
	const MINUTE = 60_000;
	const ID = "two-recovery";

	beforeEach(async () => {
		await scope.create();
		await scope.addWorkflows([ID]);
	});

	afterEach(async () => await scope.remove());

	test.each([
		["waits while this one takes over", 6, 4, true, "running"],
		["takes over what the old one left", 6, 5.5, true, "pending"],
		["waits for what a newer one dispatched", 6, 60, true, "running"],
		["ends the wait when no call can be open", 11, 60, true, "pending"],
		["does not wait when there is no other", 6, 4, false, "pending"],
	])("%s", async (_name, dispatchedAgo, upMinutes, otherBrokers, status) => {
		const now = Date.now();
		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.RUNNING,
				dispatchedAt: new Date(now - dispatchedAgo * MINUTE),
			})
			.where(eq(tables.workflowExecution.id, ID));

		await recoverOrphanedRunningExecutions(
			{ otherBrokers },
			now - upMinutes * MINUTE,
		);

		const row = await db.query.workflowExecution.findFirst({
			where: { id: ID },
		});
		expect(row?.status).toBe(status);
	});

	test.each([
		WorkflowStepExecutionStatus.RUNNING,
		WorkflowStepExecutionStatus.PENDING,
	])("leaves an execution with a %s step alone", async (status) => {
		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.RUNNING,
				dispatchedAt: new Date(Date.now() - 6 * MINUTE),
			})
			.where(eq(tables.workflowExecution.id, ID));
		await db.insert(tables.workflowStepExecution).values({
			workflowExecutionId: ID,
			stepName: "one",
			stepIndex: 0,
			status,
			idempotencyKey: `${ID}:one`,
		});

		await recoverOrphanedRunningExecutions();

		const row = await db.query.workflowExecution.findFirst({
			where: { id: ID },
		});
		expect(row?.status).toBe(WorkflowExecutionStatus.RUNNING);
	});

	test("is not held up by older executions with a running step", async () => {
		const busy = ids("busy", 10);
		await scope.addWorkflows(busy);
		await db.insert(tables.workflowStepExecution).values(
			busy.map((workflowExecutionId) => ({
				workflowExecutionId,
				stepName: "one",
				stepIndex: 0,
				status: WorkflowStepExecutionStatus.RUNNING,
				idempotencyKey: `${workflowExecutionId}:one`,
			})),
		);
		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.RUNNING,
				dispatchedAt: sql`now() - case when ${tables.workflowExecution.id} = ${ID} then interval '6 minutes' else interval '7 minutes' end`,
			})
			.where(eq(tables.workflowExecution.workflowId, scope.workflowId));

		await recoverOrphanedRunningExecutions();

		const pending = await db.query.workflowExecution.findMany({
			where: {
				workflowId: scope.workflowId,
				status: WorkflowExecutionStatus.PENDING,
			},
		});
		expect(pending.map(({ id }) => id)).toEqual([ID]);
	});

	describe("of a dispatch that this broker knows to have ended", () => {
		let services: Services;

		const read = async () =>
			await db.query.workflowExecution.findFirst({ where: { id: ID } });
		const unavailable = () => {
			throw new Error("database unavailable");
		};

		beforeEach(async () => {
			services = await startServices(scope.deploymentHost);
			vi.stubEnv("HANDLER_URL", services.url);
		});

		afterEach(() => {
			vi.useRealTimers();
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			services.close();
		});

		/** Dispatches `minutesAgo`; `answers` are what the handler's calls get. */
		async function dispatch(
			minutesAgo: number,
			...answers: (object | number)[]
		) {
			const execution = (await read())!;
			services.respond = async () => {
				const answer = answers.shift()!;
				if (answers.length === 0) {
					vi.spyOn(db, "update").mockImplementation(unavailable);
				}
				return answer;
			};
			vi.useFakeTimers({
				toFake: ["Date"],
				now: Date.now() - minutesAgo * MINUTE,
			});
			await processWorkflowExecution(execution).catch(() => undefined);
			vi.useRealTimers();
			vi.restoreAllMocks();
			expect((await read())?.status).toBe(WorkflowExecutionStatus.RUNNING);
		}

		const recover = async () => {
			await recoverOrphanedRunningExecutions(
				{ otherBrokers: true },
				Date.now() - 60 * MINUTE,
			);
			return (await read())?.status;
		};

		const SUSPENDED = { success: true, suspended: true };

		test.each([
			["a suspension", SUSPENDED],
			["an uncertain completion", { acknowledgementPending: true }],
			["an error", 500],
		])("recovers it after 5 minutes: %s", async (_name, answer) => {
			await dispatch(6, answer);

			expect(await recover()).toBe(WorkflowExecutionStatus.PENDING);
		});

		test("does not recover it earlier", async () => {
			await dispatch(4, SUSPENDED);

			expect(await recover()).toBe(WorkflowExecutionStatus.RUNNING);
		});

		test("recovers it when no call was made", async () => {
			vi.spyOn(db.query.workflowStepExecution, "findMany").mockImplementation(
				() => {
					vi.spyOn(db, "update").mockImplementation(unavailable);
					return unavailable();
				},
			);
			await dispatch(6);

			expect(services.calls).toHaveLength(0);
			expect(await recover()).toBe(WorkflowExecutionStatus.PENDING);
		});

		test.each([
			["a suspension", SUSPENDED],
			["a cut-off call", CUT_OFF],
		])("leaves it alone while a step is running: %s", async (_name, answer) => {
			await dispatch(6, answer);
			await db.insert(tables.workflowStepExecution).values({
				workflowExecutionId: ID,
				stepName: "one",
				stepIndex: 0,
				status: WorkflowStepExecutionStatus.RUNNING,
				idempotencyKey: `${ID}:one`,
			});

			expect(await recover()).toBe(WorkflowExecutionStatus.RUNNING);
		});

		test("leaves a later dispatch of another broker alone", async () => {
			await dispatch(8, SUSPENDED);
			await db
				.update(tables.workflowExecution)
				.set({ dispatchedAt: new Date(Date.now() - 6 * MINUTE) })
				.where(eq(tables.workflowExecution.id, ID));

			expect(await recover()).toBe(WorkflowExecutionStatus.RUNNING);
		});

		test("waits when an earlier call got a gateway error", async () => {
			await dispatch(6, 503, SUSPENDED);

			expect(services.calls).toHaveLength(2);
			expect(await recover()).toBe(WorkflowExecutionStatus.RUNNING);
		});

		test.each([
			[4, WorkflowExecutionStatus.RUNNING],
			[6, WorkflowExecutionStatus.PENDING],
		])(
			"does not repeat a call that was cut off, after %i minutes it is %s",
			async (minutes, status) => {
				await dispatch(minutes, CUT_OFF);

				expect(services.calls).toHaveLength(1);
				expect(await recover()).toBe(status);
			},
		);

		test("recovers it when the call was cut off after a gateway error", async () => {
			await dispatch(6, 503, CUT_OFF);

			expect(services.calls).toHaveLength(2);
			expect(await recover()).toBe(WorkflowExecutionStatus.PENDING);
		});

		test("waits when the call reached its limit", async () => {
			const timeout = AbortSignal.timeout.bind(AbortSignal);
			vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(300));
			await dispatch(6, new Promise(() => undefined));

			expect(services.calls).toHaveLength(1);
			expect(await recover()).toBe(WorkflowExecutionStatus.RUNNING);
		});

		test("waits when the call went on to another handler", async () => {
			vi.stubEnv("HANDLER_HEADLESS_HOST", "handler.test");
			vi.stubEnv("HANDLER_INTERNAL_PORT", "2");
			vi.spyOn(dns.promises, "resolve4").mockResolvedValue(["127.0.0.1"]);
			await dispatch(6, SUSPENDED);

			expect(services.calls).toHaveLength(1);
			expect(await recover()).toBe(WorkflowExecutionStatus.RUNNING);
		});
	});

	test.each([
		[11, WorkflowExecutionStatus.RUNNING],
		[60, WorkflowExecutionStatus.RUNNING],
		[61, WorkflowExecutionStatus.PENDING],
	])(
		"with a workflow timeout of an hour, after %i minutes it is %s",
		async (minutes, status) => {
			await db
				.update(tables.workflow)
				.set({ timeoutS: 3600 })
				.where(eq(tables.workflow.id, scope.workflowId));
			await db
				.update(tables.workflowExecution)
				.set({
					status: WorkflowExecutionStatus.RUNNING,
					dispatchedAt: new Date(Date.now() - minutes * MINUTE),
				})
				.where(eq(tables.workflowExecution.id, ID));

			await recoverOrphanedRunningExecutions(
				{ otherBrokers: true },
				Date.now() - 120 * MINUTE,
			);

			const row = await db.query.workflowExecution.findFirst({
				where: { id: ID },
			});
			expect(row?.status).toBe(status);
		},
	);
});

test("a completed step is not undone by an earlier invocation", async () => {
	await scope.create();
	try {
		await scope.addWorkflows(["two-step"]);
		const step = { executionId: "two-step", stepName: "one", stepIndex: 0 };
		const post = async (path: string, body: object) =>
			await workflowRoutes.request(path, {
				method: "POST",
				body: JSON.stringify({ ...step, ...body }),
			});
		await post("/step/start", {});
		await post("/step/complete", { output: 1 });
		await post("/step/retry", { error: "late", attempt: 1, maxRetries: 3 });
		await post("/step/fail", { error: "late" });
		await post("/step/complete", { output: 2 });

		const row = await db.query.workflowStepExecution.findFirst({
			where: { workflowExecutionId: "two-step" },
		});
		expect(row?.status).toBe("completed");
		expect(row?.errorMessage).toBeNull();
		expect(extractStepOutput(row?.output)).toBe(1);
	} finally {
		await scope.remove();
	}
});

describe("a workflow another broker has dispatched again", () => {
	const ID = "two-redispatched";

	beforeEach(async () => {
		await scope.create();
		await scope.addWorkflows([ID]);
	});

	afterEach(async () => await scope.remove());

	async function setRunning(dispatchedAt: Date) {
		await db
			.update(tables.workflowExecution)
			.set({ status: WorkflowExecutionStatus.RUNNING, dispatchedAt })
			.where(eq(tables.workflowExecution.id, ID));
	}

	async function read() {
		return await db.query.workflowExecution.findFirst({ where: { id: ID } });
	}

	test("is not suspended by the earlier invocation", async () => {
		await setRunning(new Date());

		await suspendExecution(ID, null, new Date(Date.now() - 30_000));

		expect((await read())?.status).toBe(WorkflowExecutionStatus.RUNNING);
	});

	test.each([
		["fails", async () => 500],
		["reports a failure", async () => ({ success: false })],
		["is uncertain", async () => ({ acknowledgementPending: true })],
		["suspends", async () => ({ success: true, suspended: true, resumeAt: 1 })],
	])("is not changed when the earlier invocation %s", async (_name, answer) => {
		const current = new Date(Date.now() + 1_000);
		const services = await startServices(scope.deploymentHost);
		services.respond = async () => {
			await setRunning(current);
			return await answer();
		};
		vi.stubEnv("HANDLER_URL", services.url);
		try {
			await processWorkflowExecution((await read())!);
		} finally {
			vi.unstubAllEnvs();
			services.close();
		}

		expect(services.calls).toHaveLength(1);
		expect(await read()).toMatchObject({
			status: WorkflowExecutionStatus.RUNNING,
			dispatchedAt: current,
			errorMessage: null,
		});
	});

	test("is not handed back by the earlier broker", async () => {
		const current = new Date(Date.now() + 1_000);
		const services = await startServices(scope.deploymentHost);
		services.respond = async () => {
			await setRunning(current);
			await releaseWorkflowExecutions();
			return 500;
		};
		vi.stubEnv("HANDLER_URL", services.url);
		try {
			await processWorkflowExecution((await read())!);
		} finally {
			vi.unstubAllEnvs();
			services.close();
		}

		expect(await read()).toMatchObject({
			status: WorkflowExecutionStatus.RUNNING,
			dispatchedAt: current,
		});
	});

	describe("refuses the calls of the earlier invocation", () => {
		const earlier = new Date(1_700_000_000_000);
		const current = new Date(1_700_000_060_000);
		const step = { executionId: ID, stepName: "one", stepIndex: 0 };
		const post = async (path: string, dispatch: Date | null, body = {}) =>
			await workflowRoutes.request(path, {
				method: "POST",
				headers: dispatch
					? { [WORKFLOW_DISPATCH_HEADER]: String(dispatch.getTime()) }
					: {},
				body: JSON.stringify({ ...step, ...body }),
			});
		const readStep = async () =>
			await db.query.workflowStepExecution.findFirst({
				where: { workflowExecutionId: ID },
			});

		beforeEach(async () => {
			await setRunning(current);
			await post("/step/start", current);
		});

		test.each([
			["/step/start", { input: "late" }],
			["/step/retry", { error: "late", attempt: 1, maxRetries: 3 }],
			["/step/complete", { output: "late" }],
			["/step/fail", { error: "late" }],
			["/complete", { output: "late" }],
			["/fail", { error: "late" }],
		])("%s", async (path, body) => {
			const before = [await read(), await readStep()];

			expect((await post(path, earlier, body)).status).toBe(409);
			expect([await read(), await readStep()]).toEqual(before);
			// The current invocation and handlers without the header go on.
			expect((await post(path, current, body)).status).toBe(200);
			expect((await post(path, null, body)).status).toBe(200);
			expect([await read(), await readStep()]).not.toEqual(before);
		});

		test("but takes its step result while no other one runs", async () => {
			await db
				.update(tables.workflowExecution)
				.set({ status: WorkflowExecutionStatus.PENDING, dispatchedAt: null })
				.where(eq(tables.workflowExecution.id, ID));

			expect((await post("/step/start", earlier)).status).toBe(409);
			expect(
				(await post("/step/complete", earlier, { output: 1 })).status,
			).toBe(200);
			expect((await readStep())?.status).toBe("completed");
		});
	});

	test.each([
		["stalled", recoverStalledWorkflows],
		["orphaned", recoverOrphanedRunningExecutions],
	])("is not recovered as %s a second time", async (_name, recover) => {
		await setRunning(new Date(Date.now() - 24 * 60 * 60_000));
		let recovery: Promise<void> | undefined;

		// The other broker recovers and dispatches it between the read and the
		// update of this one, which waits for the row lock.
		await db.transaction(async (tx) => {
			await tx
				.update(tables.workflowExecution)
				.set({ dispatchedAt: new Date() })
				.where(eq(tables.workflowExecution.id, ID));
			recovery = recover();
			await wait(500);
		});
		await recovery;

		expect((await read())?.status).toBe(WorkflowExecutionStatus.RUNNING);
	});
});
