import { Hono } from "hono";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	closeDatabase,
	db,
	eq,
	RequestLogs,
	sql,
	tables,
	WorkflowExecutionStatus,
	WorkflowStepExecutionStatus,
} from "@meetploy/db";
import { createDiagnosticMiddleware } from "@meetploy/instrumentation";
import { requestLogMode } from "@meetploy/logger";
import {
	createWorkflowRuntime,
	formatErrorForStorage,
	WORKFLOW_DISPATCH_HEADER,
	type WorkflowRuntimeContext,
} from "@meetploy/shared";

import {
	callAs,
	callHeaders,
	exactColumns,
	recordLines,
	type SeededProject,
	seedProject,
} from "./request-logs.test-helpers.js";
import { workflowRoutes } from "./routes/workflow.js";
import { pollWorkflowExecutions } from "./workflow-polling.js";

// The poller claims every execution it finds.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

const handler = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@meetploy/tools", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	handlerInternalFetch: handler.fetch,
}));

const app = new Hono();
app.use("*", createDiagnosticMiddleware("broker"));
app.route("/workflow", workflowRoutes);

const MINUTE = 60_000;
const TRACE = "0123456789abcdef0123456789abcdef";
const { PENDING, RUNNING, COMPLETED, FAILED, CANCELLED } =
	WorkflowExecutionStatus;
const workflowId = ({ projectId }: SeededProject) => `workflow-of-${projectId}`;

type Context = WorkflowRuntimeContext<{ order: number }, unknown>;

let off: SeededProject;
let full: SeededProject;
let lines: string[];
let modes: string[];
let run: (context: Context) => unknown;

async function trigger(project: SeededProject): Promise<string> {
	const { executionId } = await callAs<{ executionId: string }>(
		app,
		project,
		"/workflow/trigger",
		{
			workflowId: workflowId(project),
			workflowName: "fulfil",
			input: { order: 7 },
			traceId: TRACE,
		},
	);
	return executionId;
}

async function execution(id: string) {
	const row = await db.query.workflowExecution.findFirst({
		where: { id },
		with: { stepExecutions: { orderBy: { stepIndex: "asc" } } },
	});
	if (!row) {
		throw new Error("Execution not found");
	}
	return row;
}

type Execution = Awaited<ReturnType<typeof execution>>;

const wakesAt = (step: Execution["stepExecutions"][number]) =>
	(step.output as { output?: { resumeAt?: number } } | null)?.output?.resumeAt;

/** What the rows of a run tell more exactly than by the hour. */
const exact = ({ stepExecutions, ...row }: Execution) => ({
	run: exactColumns(row),
	steps: stepExecutions.map((step) => [
		...exactColumns(step),
		...((wakesAt(step) ?? 0) % 3_600_000 === 0 ? [] : ["resumeAt"]),
	]),
});

/** Polls and waits until the execution has ended or sleeps again. */
async function poll(id: string): Promise<Execution> {
	const before = await execution(id);
	await pollWorkflowExecutions({});
	return await vi.waitFor(
		async () => {
			const row = await execution(id);
			expect(row.status).not.toBe(RUNNING);
			expect([row.status, row.resumeAt]).not.toEqual([
				PENDING,
				before.resumeAt,
			]);
			return row;
		},
		{ timeout: 5000 },
	);
}

/** Lets time pass for an execution without waiting for it. */
async function pass(id: string, ms: number): Promise<void> {
	const ago = sql`make_interval(secs => ${ms / 1000})`;
	await db.execute(sql`
		update workflow_execution set
			resume_at = resume_at - ${ago},
			started_at = started_at - ${ago},
			dispatched_at = dispatched_at - ${ago}
		where id = ${id}`);
	await db.execute(sql`
		update workflow_step_execution set
			created_at = case when status = ${WorkflowStepExecutionStatus.RUNNING}
				then created_at - ${ago} else created_at end,
			output = case when output #> '{output,resumeAt}' is null then output
				else jsonb_set(output, '{output,resumeAt}',
					to_jsonb((output #> '{output,resumeAt}')::numeric - ${ms})) end
		where workflow_execution_id = ${id}`);
}

/** The state in which a broker leaves an execution that it dispatched. */
async function leaveRunning(id: string): Promise<void> {
	await db
		.update(tables.workflowExecution)
		.set({ status: RUNNING, startedAt: new Date(), dispatchedAt: new Date() })
		.where(eq(tables.workflowExecution.id, id));
}

const cancel = async (project: SeededProject, id: string) =>
	await callAs(app, project, "/workflow/cancel", { executionId: id });

/** What the handler does with a dispatch, on its own step runtime. */
async function dispatch(
	_host: string,
	_path: string,
	init: { headers: Record<string, string>; body: string },
): Promise<Response> {
	// Lines and spans of a call depend on this.
	modes.push(requestLogMode());
	const id = init.headers["X-Ploy-Workflow-Execute"];
	const { input, completedSteps } = JSON.parse(init.body) as {
		input: { order: number };
		completedSteps: Record<string, unknown>;
	};
	const project = (await execution(id)).sourceProjectId?.endsWith("full")
		? full
		: off;
	const runtime = createWorkflowRuntime({
		formatError: formatErrorForStorage,
		post: async (path, body) =>
			await app.request(`/workflow/${path}`, {
				method: "POST",
				headers: {
					...callHeaders(project),
					[WORKFLOW_DISPATCH_HEADER]: init.headers[WORKFLOW_DISPATCH_HEADER],
				},
				body,
			}),
	});
	try {
		const output = await runtime.executeWorkflow(
			id,
			run as never,
			input,
			{},
			0,
			undefined,
			{ suspendable: true, completedSteps },
		);
		return Response.json(
			runtime.isSuspended(output)
				? { success: true, suspended: true, resumeAt: output.resumeAt }
				: { success: true, output },
		);
	} catch (error) {
		return Response.json({ success: false, error: String(error) });
	}
}

beforeAll(async () => {
	off = await seedProject(RequestLogs.OFF);
	full = await seedProject(RequestLogs.FULL);
	for (const project of [off, full]) {
		await db.insert(tables.workflow).values({
			id: workflowId(project),
			name: "fulfil",
			organizationId: project.organizationId,
		});
	}
	lines = recordLines();
});

beforeEach(async () => {
	await db.delete(tables.workflowExecution);
	await db.delete(tables.workflowStepExecution);
	await db.delete(tables.liveLog);
	handler.fetch.mockReset();
	handler.fetch.mockImplementation(dispatch);
	run = async ({ step }) => await step.run("pack", () => "packed");
	lines.length = 0;
	modes = [];
});

afterAll(async () => {
	vi.restoreAllMocks();
	await closeDatabase();
	await database.drop();
});

const nothing = (steps: number) => ({
	run: [],
	steps: Array.from({ length: steps }, () => []),
});

describe("a workflow run of a project with request logs off", () => {
	test("has only the times it needs, and none when it is done", async () => {
		let packed = 0;
		let running: Execution | undefined;
		run = async ({ step }) => {
			await step.run("pack", async () => {
				packed++;
				running = await execution(id);
			});
			await step.sleep(90 * MINUTE);
			return await step.run("send", () => "sent");
		};

		const id = await trigger(off);
		const waiting = await execution(id);
		expect(waiting.traceId).toBeNull();
		// Its place in the line.
		expect(exact(waiting)).toEqual({ run: ["createdAt"], steps: [] });

		const asleep = await poll(id);
		expect(running && exact(running)).toEqual({
			run: ["dispatchedAt", "startedAt"],
			steps: [["createdAt"]],
		});
		expect(asleep.status).toBe(PENDING);
		expect(exact(asleep)).toEqual({
			run: ["resumeAt", "startedAt"],
			steps: [[], ["resumeAt"]],
		});
		expect(asleep.resumeAt?.getTime()).toBeGreaterThan(
			Date.now() + 89 * MINUTE,
		);

		await pollWorkflowExecutions({});
		expect((await execution(id)).status).toBe(PENDING);
		await pass(id, 91 * MINUTE);
		const done = await poll(id);
		expect(done).toMatchObject({ status: COMPLETED, output: "sent" });
		expect(done.completedAt).not.toBeNull();
		expect(exact(done)).toEqual(nothing(3));
		expect(wakesAt(done.stepExecutions[1])).toBeLessThanOrEqual(Date.now());
		expect(packed).toBe(1);
	});

	test("forgets when a sleep ended as soon as it goes on", async () => {
		let running: Execution | undefined;
		run = async ({ step }) => {
			await step.sleep(5 * MINUTE);
			await step.run("pack", async () => {
				running = await execution(id);
			});
			await step.sleep(300 * MINUTE);
		};
		const id = await trigger(off);
		await poll(id);
		await pass(id, 6 * MINUTE);
		const asleep = await poll(id);
		expect(running && exact(running).steps).toEqual([[], ["createdAt"]]);
		expect(exact(asleep).steps).toEqual([[], [], ["resumeAt"]]);
	});

	describe("has no exact time left", () => {
		const sleeping = async () => {
			run = async ({ step }) => {
				await step.run("pack", () => "packed");
				await step.sleep(90 * MINUTE);
			};
			const id = await trigger(off);
			expect(exact(await poll(id)).run).toEqual(["resumeAt", "startedAt"]);
			return id;
		};

		test("when it fails", async () => {
			run = async ({ step }) =>
				await step.run("pack", () => {
					throw new Error("no stock");
				});
			const id = await trigger(off);
			const failed = await poll(id);
			expect(failed).toMatchObject({
				status: FAILED,
				stepExecutions: [{ status: WorkflowStepExecutionStatus.FAILED }],
			});
			expect(exact(failed)).toEqual(nothing(1));
			await vi.waitFor(async () => {
				const logged = await db.query.liveLog.findMany();
				expect(logged).toHaveLength(1);
				expect(JSON.stringify(logged)).not.toContain(id);
			});
		});

		test("when the handler fails", async () => {
			handler.fetch.mockResolvedValue(new Response("broken", { status: 500 }));
			const failed = await poll(await trigger(off));
			expect(failed.status).toBe(FAILED);
			expect(exact(failed)).toEqual(nothing(0));
		});

		test("when it has no host", async () => {
			const id = await trigger({ ...off, deploymentHost: "" });
			const failed = await poll(id);
			expect(failed.errorMessage).toBe("Missing deployment host");
			expect(exact(failed)).toEqual(nothing(0));
		});

		test("when it is cancelled before it starts", async () => {
			const id = await trigger(off);
			await cancel(off, id);
			const cancelled = await execution(id);
			expect(cancelled.status).toBe(CANCELLED);
			expect(exact(cancelled)).toEqual(nothing(0));
		});

		test("when it is cancelled while it sleeps", async () => {
			const id = await sleeping();
			await cancel(off, id);
			expect(exact(await execution(id))).toEqual(nothing(2));
		});

		test("when it is cancelled in the middle of a step", async () => {
			const steps: string[] = [];
			run = async ({ step }) => {
				await step.run("pack", async () => {
					steps.push("pack");
					await cancel(off, id);
					expect(exact(await execution(id))).toEqual(nothing(1));
				});
				await step.run("send", () => steps.push("send"));
			};
			const id = await trigger(off);
			await poll(id);
			await vi.waitFor(async () =>
				expect((await execution(id)).stepExecutions).toMatchObject([
					{ status: WorkflowStepExecutionStatus.COMPLETED },
				]),
			);
			await pollWorkflowExecutions({});
			expect(steps).toEqual(["pack"]);
			expect(exact(await execution(id))).toEqual(nothing(1));
		});

		test("when it is cancelled just before a sleep is recorded", async () => {
			const id = await trigger(off);
			await leaveRunning(id);
			const step = { executionId: id, stepName: "__sleep_0", stepIndex: 0 };
			await callAs(app, off, "/workflow/step/start", step);
			await cancel(off, id);
			await callAs(app, off, "/workflow/step/complete", {
				...step,
				input: { sleptMs: 90 * MINUTE },
				output: {
					sleptMs: 90 * MINUTE,
					resumeAt: Date.now() + 90 * MINUTE,
				},
			});
			const cancelled = await execution(id);
			expect(wakesAt(cancelled.stepExecutions[0])).toBeGreaterThan(0);
			expect(exact(cancelled)).toEqual(nothing(1));
		});

		test.each([
			["project", { sourceProjectId: "deleted-project" }],
			["workflow", { workflowId: "deleted-workflow" }],
		])("when its %s is deleted", async (_name, values) => {
			const id = await sleeping();
			await db
				.update(tables.workflowExecution)
				.set(values)
				.where(eq(tables.workflowExecution.id, id));
			await pollWorkflowExecutions({});
			const cancelled = await execution(id);
			expect(cancelled.status).toBe(CANCELLED);
			expect(exact(cancelled)).toEqual(nothing(2));
		});

		test("when it takes too long", async () => {
			const id = await sleeping();
			await pass(id, 91 * MINUTE + 11 * MINUTE);
			await pollWorkflowExecutions({});
			const failed = await execution(id);
			expect(failed.errorMessage).toContain("exceeded timeout");
			expect(exact(failed)).toEqual(nothing(2));
		});

		test("when its broker stopped in the middle of a step", async () => {
			const id = await trigger(off);
			await leaveRunning(id);
			await callAs(app, off, "/workflow/step/start", {
				executionId: id,
				stepName: "pack",
				stepIndex: 0,
			});
			await pass(id, 3 * MINUTE);
			await pollWorkflowExecutions({});
			const failed = await execution(id);
			expect(failed).toMatchObject({
				status: FAILED,
				stepExecutions: [{ status: WorkflowStepExecutionStatus.FAILED }],
			});
			expect(exact(failed)).toEqual(nothing(1));
		});

		test("when its broker stopped between two steps", async () => {
			const id = await trigger(off);
			await leaveRunning(id);
			await pass(id, 6 * MINUTE);
			const done = await poll(id);
			expect(done.status).toBe(COMPLETED);
			expect(exact(done)).toEqual(nothing(1));
		});

		test("when nobody knows whether it was completed", async () => {
			handler.fetch.mockResolvedValue(
				Response.json({ success: false, acknowledgementPending: true }),
			);
			const id = await trigger(off);
			await pollWorkflowExecutions({});
			await vi.waitFor(async () =>
				expect((await execution(id)).errorMessage).not.toBeNull(),
			);
			await pass(id, 99 * MINUTE);
			await pollWorkflowExecutions({});
			expect(exact(await execution(id)).run).toEqual([
				"dispatchedAt",
				"startedAt",
			]);
			await pass(id, 2 * MINUTE);
			await pollWorkflowExecutions({});
			const held = await execution(id);
			expect(held.status).toBe(RUNNING);
			expect(exact(held)).toEqual(nothing(0));
			await pollWorkflowExecutions({});
			expect(handler.fetch).toHaveBeenCalledTimes(1);

			await cancel(off, id);
			expect((await execution(id)).status).toBe(CANCELLED);
		});

		test("when the setting is turned off while it sleeps", async () => {
			run = async ({ step }) => await step.sleep(90 * MINUTE);
			const id = await trigger({ ...off, requestLogs: RequestLogs.FULL });
			expect((await execution(id)).traceId).toBe(TRACE);
			await poll(id);
			await pass(id, 91 * MINUTE);
			const done = await poll(id);
			expect(done).toMatchObject({ status: COMPLETED, traceId: null });
			// Its id is replaced when the stored data of the project is deleted.
			expect(exact(done)).toEqual({ run: ["id"], steps: [[]] });
		});
	});

	test("is not mentioned in what the broker writes down", async () => {
		const done = await trigger(off);
		await poll(done);
		expect(lines).toEqual([]);
		expect(new Set(modes)).toEqual(new Set(["off"]));

		const ids = [done];
		const failing = async (
			prepare: () => unknown,
			ms = 0,
			stepName?: string,
		) => {
			prepare();
			const id = await trigger(off);
			ids.push(id);
			if (ms > 0) {
				await leaveRunning(id);
				if (stepName) {
					await callAs(app, off, "/workflow/step/start", {
						executionId: id,
						stepName,
						stepIndex: 0,
					});
				}
				await pass(id, ms);
			}
			await poll(id);
		};
		await failing(() => {
			run = () => {
				throw new Error("no stock");
			};
		});
		await failing(() =>
			handler.fetch.mockResolvedValue(
				new Response(`${off.deploymentHost} is down`, { status: 500 }),
			),
		);
		await failing(() => undefined, 6 * MINUTE);
		await failing(() => undefined, 11 * MINUTE);
		await failing(() => undefined, 3 * MINUTE, "pack");

		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) {
			for (const secret of [...ids, "jobs-", "no stock", "fulfil", "pack"]) {
				expect(line).not.toContain(secret);
			}
		}
	});
});

describe("a workflow run of a project with request logs full", () => {
	test("is stored and logged as before", async () => {
		run = async ({ step }) => {
			await step.sleep(90 * MINUTE);
			await step.run("pack", () => "packed");
		};
		const before = Date.now();
		const id = await trigger(full);
		const waiting = await execution(id);
		expect(waiting.traceId).toBe(TRACE);
		const asleep = await poll(id);
		await pass(id, 91 * MINUTE);
		const woken = await execution(id);
		const done = await poll(id);

		expect(done).toMatchObject({
			status: COMPLETED,
			traceId: TRACE,
			createdAt: waiting.createdAt,
			startedAt: woken.startedAt,
		});
		expect(done.dispatchedAt?.getTime()).toBeGreaterThanOrEqual(before);
		for (const time of [done.updatedAt, done.completedAt]) {
			expect(time?.getTime()).toBeGreaterThanOrEqual(before);
			expect(time?.getTime()).toBeLessThanOrEqual(Date.now());
		}
		expect(wakesAt(asleep.stepExecutions[0])).toBe(asleep.resumeAt?.getTime());
		expect(done.stepExecutions[0]).toEqual(woken.stepExecutions[0]);
		expect(exactColumns(done.stepExecutions[1])).toEqual(["createdAt", "id"]);
		expect(lines).toEqual([
			expect.stringContaining("Workflow execution completed"),
		]);
		expect(lines[0]).toContain(id);
		expect(new Set(modes)).toEqual(new Set(["full"]));
	});

	test("keeps its times when it is cancelled or held", async () => {
		run = async ({ step }) => await step.sleep(90 * MINUTE);
		const cancelled = await trigger(full);
		const asleep = await poll(cancelled);
		await cancel(full, cancelled);
		expect(await execution(cancelled)).toMatchObject({
			status: CANCELLED,
			createdAt: asleep.createdAt,
			startedAt: asleep.startedAt,
			resumeAt: asleep.resumeAt,
			stepExecutions: asleep.stepExecutions,
		});

		handler.fetch.mockResolvedValue(
			Response.json({ success: false, acknowledgementPending: true }),
		);
		const id = await trigger(full);
		await pollWorkflowExecutions({});
		await vi.waitFor(async () =>
			expect((await execution(id)).errorMessage).not.toBeNull(),
		);
		await pass(id, 101 * MINUTE);
		const held = await execution(id);
		await pollWorkflowExecutions({});
		expect(await execution(id)).toEqual(held);
	});
});

test("the usage of a workflow is the same, and has no exact time with request logs off", async () => {
	const usageOf = async (project: SeededProject) => {
		await db.delete(tables.workflowUsageLog);
		await trigger(project);
		const [row] = await db.query.workflowUsageLog.findMany({
			where: { workflowId: workflowId(project) },
		});
		const { executionCount, price, metadata } = row;
		return {
			exact: exactColumns(row),
			usage: { executionCount, price, metadata },
		};
	};
	const [ofOff, ofFull] = [await usageOf(off), await usageOf(full)];
	expect(ofOff.exact).toEqual([]);
	expect(ofFull.exact).toEqual(["createdAt", "id"]);
	expect(ofOff.usage).toEqual(ofFull.usage);
	expect(ofOff.usage.executionCount).toBe(1);
});
