import { createServer, type Server } from "node:http";

import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";

import {
	db,
	eq,
	inArray,
	ProjectKind,
	tables,
	WorkflowExecutionStatus,
	WorkflowStepExecutionStatus,
} from "@meetploy/db";
import { WORKFLOW_DISPATCH_HEADER } from "@meetploy/shared";

import { workflowRoutes } from "./routes/workflow.js";
import {
	enforceStepTimeouts,
	enforceWorkflowTimeouts,
	processWorkflowExecution,
	recoverOrphanedRunningExecutions,
	releaseWorkflowExecutions,
} from "./workflow-polling.js";

import type { AddressInfo } from "node:net";

const ID = "workflow-calls-once";
const MINUTE_MS = 60_000;

let handler: Server;
let requests: number;
/** What the handler does with each call; the last one stands for the rest. */
let answers: ("break" | "never" | number)[];
let callLimits: number[];

async function listen(server: Server): Promise<string> {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return String((server.address() as AddressInfo).port);
}

async function clean() {
	await db
		.delete(tables.workflowStepExecution)
		.where(
			inArray(
				tables.workflowStepExecution.workflowExecutionId,
				db
					.select({ id: tables.workflowExecution.id })
					.from(tables.workflowExecution)
					.where(eq(tables.workflowExecution.workflowId, ID)),
			),
		);
	await db
		.delete(tables.workflowExecution)
		.where(eq(tables.workflowExecution.workflowId, ID));
	await db.delete(tables.workflow).where(eq(tables.workflow.id, ID));
	await db.delete(tables.project).where(eq(tables.project.id, ID));
	await db.delete(tables.organization).where(eq(tables.organization.id, ID));
}

beforeEach(async () => {
	requests = 0;
	callLimits = [];
	handler = createServer((request, response) => {
		const answer = answers[Math.min(requests, answers.length - 1)];
		requests++;
		request.resume();
		if (answer === "break") {
			request.on("end", () => request.socket.destroy());
		} else if (answer !== "never") {
			response.writeHead(answer, { "Content-Type": "application/json" });
			response.end(JSON.stringify({ success: true }));
		}
	});
	vi.stubEnv("HANDLER_HEADLESS_HOST", "");
	vi.stubEnv("HANDLER_URL", `http://127.0.0.1:${await listen(handler)}`);

	await clean();
	await db.insert(tables.organization).values({ id: ID, name: ID });
	await db.insert(tables.project).values({
		id: ID,
		name: ID,
		organizationId: ID,
		deploymentUrl: `${ID}.example.test`,
		kind: ProjectKind.DYNAMIC,
	});
});

afterEach(() => {
	handler.closeAllConnections();
	handler.close();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

afterAll(clean);

/** Lets the limit of each call expire after 300 ms. */
function shortenCallLimit() {
	const timeout = AbortSignal.timeout.bind(AbortSignal);
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		callLimits.push(ms);
		return timeout(300);
	});
}

async function addExecution(timeoutS: number | null = null) {
	await db
		.insert(tables.workflow)
		.values({ id: ID, name: ID, organizationId: ID, timeoutS });
	const [execution] = await db
		.insert(tables.workflowExecution)
		.values({
			workflowId: ID,
			workflowName: ID,
			deploymentHost: `${ID}.example.test`,
			sourceProjectId: ID,
		})
		.returning();
	return execution;
}

const readExecution = async () =>
	await db.query.workflowExecution.findFirst({ where: { workflowId: ID } });

/** Dispatches directly: a poll would also claim the rows of other spec files. */
async function runWorkflow(timeoutS: number | null = null) {
	await processWorkflowExecution(await addExecution(timeoutS));
	return await readExecution();
}

/** Dispatches as if it were `minutes` ago. */
async function dispatchMinutesAgo(minutes: number) {
	const execution = await readExecution();
	vi.useFakeTimers({
		toFake: ["Date"],
		now: Date.now() - minutes * MINUTE_MS,
	});
	try {
		await processWorkflowExecution(execution!);
	} finally {
		vi.useRealTimers();
	}
}

/** Recovers as a broker with BROKER_DRAIN_SECONDS that is up for an hour. */
async function recover() {
	await recoverOrphanedRunningExecutions(
		{ otherBrokers: true },
		Date.now() - 60 * MINUTE_MS,
	);
	return (await readExecution())?.status;
}

interface WorkflowCall {
	completedSteps: Record<string, unknown>;
}

/**
 * A handler that runs the steps "one" and "two" and reports them as the real
 * one does. With `diesAfter`, it is gone for good once that step is saved.
 */
async function startPod(name: string, ran: string[], diesAfter?: string) {
	const pod = createServer((request, response) => {
		void (async () => {
			let text = "";
			for await (const chunk of request) {
				text += String(chunk);
			}
			const { completedSteps } = JSON.parse(text) as WorkflowCall;
			const executionId = String(request.headers["x-ploy-workflow-execute"]);
			const report = async (path: string, body: object) => {
				const answer = await workflowRoutes.request(path, {
					method: "POST",
					headers: {
						[WORKFLOW_DISPATCH_HEADER]: String(
							request.headers[WORKFLOW_DISPATCH_HEADER.toLowerCase()],
						),
					},
					body: JSON.stringify({ executionId, ...body }),
				});
				expect(answer.status).toBe(200);
			};
			for (const [stepIndex, stepName] of ["one", "two"].entries()) {
				if (stepName in completedSteps) {
					continue;
				}
				await report("/step/start", { stepName, stepIndex });
				ran.push(`${stepName} on ${name}`);
				await report("/step/complete", { stepName, stepIndex, output: name });
				if (stepName === diesAfter) {
					pod.close();
					pod.closeAllConnections();
					return;
				}
			}
			await report("/complete", { output: "done" });
			response.end(JSON.stringify({ success: true }));
		})();
	});
	const url = `http://127.0.0.1:${await listen(pod)}`;
	return { url, close: () => pod.close() };
}

test.each([
	[null, 10.5],
	[3600, 60.5],
])(
	"a workflow with a timeout of %s s fails after one call of %s minutes",
	async (timeoutS, limitMinutes) => {
		answers = ["never"];
		shortenCallLimit();

		const execution = await runWorkflow(timeoutS);

		expect(callLimits).toEqual([limitMinutes * MINUTE_MS]);
		expect(requests).toBe(1);
		expect(execution?.status).toBe(WorkflowExecutionStatus.FAILED);
		expect(await recover()).toBe(WorkflowExecutionStatus.FAILED);
	},
	30_000,
);

test("a workflow goes on with another pod when its pod dies between two steps", async () => {
	const ran: string[] = [];
	const first = await startPod("first", ran, "one");
	const second = await startPod("second", ran);
	await addExecution();

	vi.stubEnv("HANDLER_URL", first.url);
	await dispatchMinutesAgo(6);
	expect(ran).toEqual(["one on first"]);

	vi.stubEnv("HANDLER_URL", second.url);
	expect(await recover()).toBe(WorkflowExecutionStatus.PENDING);
	await dispatchMinutesAgo(0);

	expect(ran).toEqual(["one on first", "two on second"]);
	expect(await readExecution()).toMatchObject({
		status: WorkflowExecutionStatus.COMPLETED,
		output: "done",
	});
	second.close();
});

test("a call that is cut off is not repeated, and the workflow goes on", async () => {
	answers = ["break", 200];

	const execution = await runWorkflow();

	expect(requests).toBe(1);
	expect(execution?.status).toBe(WorkflowExecutionStatus.RUNNING);
	expect(execution?.errorMessage).toBeNull();
}, 30_000);

test.each([502, 503, 504])("a call is repeated after a %i", async (status) => {
	answers = [status, 200];

	await runWorkflow();

	expect(requests).toBe(2);
});

test("a call is repeated until a handler can be reached", async () => {
	answers = [200];
	const { HANDLER_URL } = process.env;
	const gone = createServer();
	const port = await listen(gone);
	await new Promise((resolve) => gone.close(resolve));
	vi.stubEnv("HANDLER_URL", `http://127.0.0.1:${port}`);
	setTimeout(() => vi.stubEnv("HANDLER_URL", HANDLER_URL), 500);

	await runWorkflow();

	expect(requests).toBe(1);
});

const readStep = async (executionId: string) =>
	await db.query.workflowStepExecution.findFirst({
		where: { workflowExecutionId: executionId },
	});

/** Reports to the broker as the handler of the current dispatch does. */
async function report(path: string, body: object = {}) {
	const execution = await readExecution();
	const answer = await workflowRoutes.request(path, {
		method: "POST",
		headers: {
			[WORKFLOW_DISPATCH_HEADER]: String(execution!.dispatchedAt?.getTime()),
		},
		body: JSON.stringify({
			executionId: execution!.id,
			stepName: "step",
			stepIndex: 0,
			...body,
		}),
	});
	expect(answer.status).toBe(200);
}

/** A workflow whose call breaks, or runs on, while its only step runs. */
async function runStep({ breaks }: { breaks: boolean }) {
	const execution = await addExecution();
	const pod = createServer((request) => {
		request.resume();
		request.on("end", () => {
			void report("/step/start").then(() => {
				if (breaks) {
					request.socket.destroy();
				}
			});
		});
	});
	vi.stubEnv("HANDLER_URL", `http://127.0.0.1:${await listen(pod)}`);
	const dispatch = processWorkflowExecution(execution);
	if (breaks) {
		await dispatch;
	} else {
		await vi.waitFor(async () => {
			expect(await readStep(execution.id)).toBeDefined();
		});
	}
	return {
		id: execution.id,
		async end() {
			pod.close();
			pod.closeAllConnections();
			await dispatch;
		},
	};
}

/** Lets the step, or the whole workflow, have started `minutes` ago. */
async function startedMinutesAgo(what: "step" | "workflow", minutes: number) {
	const startedAt = new Date(Date.now() - minutes * MINUTE_MS);
	const execution = await readExecution();
	if (what === "workflow") {
		await db
			.update(tables.workflowExecution)
			.set({ startedAt })
			.where(eq(tables.workflowExecution.id, execution!.id));
		return;
	}
	await db
		.update(tables.workflowStepExecution)
		.set({ createdAt: startedAt })
		.where(eq(tables.workflowStepExecution.workflowExecutionId, execution!.id));
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Starts `work` while `change` is written, but not committed yet. */
async function whileUncommitted(
	work: () => Promise<void>,
	change: (tx: Transaction) => Promise<void>,
) {
	let started: Promise<void> | undefined;
	await db.transaction(async (tx) => {
		await change(tx);
		started = work();
		await new Promise((resolve) => setTimeout(resolve, 300));
	});
	await started;
}

test("a step that is cut off says so, and can still finish", async () => {
	const { id, end } = await runStep({ breaks: true });

	expect(await readStep(id)).toMatchObject({
		status: WorkflowStepExecutionStatus.RUNNING,
		errorMessage: expect.stringMatching(/^Cut off: .*handler was stopped/),
	});

	await report("/step/complete", { output: "late but in time" });
	expect(await readStep(id)).toMatchObject({
		status: WorkflowStepExecutionStatus.COMPLETED,
		errorMessage: null,
	});
	await report("/complete", { output: "done" });
	expect((await readExecution())?.status).toBe(
		WorkflowExecutionStatus.COMPLETED,
	);
	await end();
});

/** Reports everything a handler can report about the step, too late. */
async function reportLate() {
	await report("/step/retry", { error: "late", attempt: 1 });
	await report("/step/complete", { output: "late" });
	await report("/step/fail", { error: "late" });
	await report("/step/start");
	await report("/complete", { output: "late" });
}

test.each([
	["cut off", /was cut off: .*handler was stopped.*not started again/],
	["left by its broker", /exceeded timeout of \d+s\. Ploy was restarted/],
	["too slow", /^Step ('step' )?exceeded timeout of \d+s$/],
])(
	"a step that is %s fails at its limit for good, with the reason",
	async (what, reason) => {
		const { id, end } = await runStep({ breaks: what === "cut off" });
		if (what === "left by its broker") {
			await releaseWorkflowExecutions({ otherBrokers: true });
		}
		// The handler still runs, and tries again.
		await report("/step/retry", { error: "first attempt", attempt: 1 });
		await startedMinutesAgo("step", 61);
		await enforceStepTimeouts();

		const step = await readStep(id);
		const execution = await readExecution();
		expect(step?.status).toBe(WorkflowStepExecutionStatus.FAILED);
		expect(step?.errorMessage).toMatch(reason);
		expect(execution?.status).toBe(WorkflowExecutionStatus.FAILED);
		expect(execution?.errorMessage).toMatch(reason);

		await reportLate();
		expect(await readStep(id)).toEqual(step);
		expect(await readExecution()).toEqual(execution);
		await end();
	},
);

test.each([
	["cut off", /exceeded timeout of \d+s\. .*cut off: .*was stopped/],
	["left by its broker", /exceeded timeout of \d+s\. Ploy was restarted/],
	["too slow", /^Workflow exceeded timeout of \d+s$/],
])(
	"a workflow whose step is %s fails at its limit for good, with the reason",
	async (what, reason) => {
		const { end } = await runStep({ breaks: what === "cut off" });
		if (what === "left by its broker") {
			await releaseWorkflowExecutions({ otherBrokers: true });
		}
		await startedMinutesAgo("workflow", 61);
		await enforceWorkflowTimeouts();

		const execution = await readExecution();
		expect(execution?.status).toBe(WorkflowExecutionStatus.FAILED);
		expect(execution?.errorMessage).toMatch(reason);

		await reportLate();
		expect(await readExecution()).toEqual(execution);
		await end();
	},
);

test("a step that finishes at its limit does not fail its workflow", async () => {
	const { id, end } = await runStep({ breaks: true });
	await startedMinutesAgo("step", 61);

	await whileUncommitted(enforceStepTimeouts, async (tx) => {
		await tx
			.update(tables.workflowStepExecution)
			.set({ status: WorkflowStepExecutionStatus.COMPLETED })
			.where(eq(tables.workflowStepExecution.workflowExecutionId, id));
	});

	expect((await readStep(id))?.status).toBe(
		WorkflowStepExecutionStatus.COMPLETED,
	);
	expect((await readExecution())?.status).toBe(WorkflowExecutionStatus.RUNNING);
	await end();
});

test("a step that is started again at its limit gets its full time", async () => {
	const { id, end } = await runStep({ breaks: true });
	await startedMinutesAgo("step", 61);

	await whileUncommitted(enforceStepTimeouts, async (tx) => {
		await tx
			.update(tables.workflowStepExecution)
			.set({ createdAt: new Date() })
			.where(eq(tables.workflowStepExecution.workflowExecutionId, id));
	});

	expect((await readStep(id))?.status).toBe(
		WorkflowStepExecutionStatus.RUNNING,
	);
	expect((await readExecution())?.status).toBe(WorkflowExecutionStatus.RUNNING);
	await end();
});

test("a step cannot be started again while its limit ends the workflow", async () => {
	const { id, end } = await runStep({ breaks: true });

	await whileUncommitted(
		async () => await report("/step/start"),
		async (tx) => {
			await tx
				.update(tables.workflowExecution)
				.set({ status: WorkflowExecutionStatus.FAILED })
				.where(eq(tables.workflowExecution.id, id));
			await tx
				.update(tables.workflowStepExecution)
				.set({ status: WorkflowStepExecutionStatus.FAILED })
				.where(eq(tables.workflowStepExecution.workflowExecutionId, id));
		},
	);

	expect((await readStep(id))?.status).toBe(WorkflowStepExecutionStatus.FAILED);
	await end();
});

test("steps of onError are recorded after the workflow has reached its limit", async () => {
	const { id, end } = await runStep({ breaks: false });
	await report("/step/fail", { error: "broken" });
	const [running, later] = [
		{ stepName: "clean up", stepIndex: 1 },
		{ stepName: "tell someone", stepIndex: 2 },
	];
	await report("/step/start", running);
	await startedMinutesAgo("workflow", 61);
	await enforceWorkflowTimeouts();

	await report("/step/complete", running);
	await report("/step/start", later);
	await report("/step/complete", later);

	const steps = await db.query.workflowStepExecution.findMany({
		where: { workflowExecutionId: id },
		orderBy: { stepIndex: "asc" },
	});
	expect(steps.map((step) => step.status)).toEqual([
		WorkflowStepExecutionStatus.FAILED,
		WorkflowStepExecutionStatus.COMPLETED,
		WorkflowStepExecutionStatus.COMPLETED,
	]);
	expect((await readExecution())?.status).toBe(WorkflowExecutionStatus.FAILED);
	await end();
});
