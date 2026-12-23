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
	tables,
	WorkflowExecutionStatus,
} from "@meetploy/db";

import {
	call,
	createScope,
	type HandlerCall,
	killBrokers,
	type Services,
	startBroker,
	startServices,
	wait,
} from "./broker-process.test-helpers.js";
import { findOtherBrokersRuns } from "./cron-polling.js";
import { extractStepOutput, workflowRoutes } from "./routes/workflow.js";
import {
	recoverOrphanedRunningExecutions,
	recoverStalledWorkflows,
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
			},
			{ timeout: 5_000 },
		);
	});
});

describe("runs of another broker", () => {
	const TICK = 1_700_000_000;
	const NOW = Date.now();
	const MINUTE = 60_000;
	const binding = { id: "two-other-cron", lastTriggeredTick: TICK };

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

	const remove = async () =>
		await db
			.delete(tables.cronExecution)
			.where(eq(tables.cronExecution.projectCronBindingId, binding.id));

	beforeEach(remove);
	afterAll(remove);

	test.each([
		["started before this process, which is new", 30, 1, true],
		["started before this process, long ago", 30, 3, false],
		["started a moment ago beside this process", 1, 60, true],
		["started long ago beside this process", 3, 60, false],
	])("%s", async (_name, triggeredMinutes, upMinutes, held) => {
		await addRun(triggeredMinutes * MINUTE);

		expect(
			await findOtherBrokersRuns([binding], NOW, NOW - upMinutes * MINUTE),
		).toEqual(held ? [binding] : []);
	});

	test("ignores finished runs and runs triggered by hand", async () => {
		await addRun(1_000, { status: CronExecutionStatus.COMPLETED });
		await addRun(1_000, { scheduledTime: new Date(TICK * 1000 + 123) });

		expect(await findOtherBrokersRuns([binding], NOW, NOW)).toEqual([]);
	});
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
