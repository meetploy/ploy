import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import {
	FORMAT_ERROR_FOR_STORAGE_JS,
	WORKFLOW_STEP_RUNTIME_JS,
} from "./workflow-runtime.js";
import {
	createWorkflowRuntime,
	formatErrorForStorage,
	type WorkflowResume,
	type WorkflowRuntime,
	type WorkflowRuntimeContext,
	type WorkflowRuntimeOptions,
} from "./workflow-step-runtime.js";

type Workflow = (
	context: WorkflowRuntimeContext<unknown, unknown>,
) => Promise<unknown>;

/** In-memory stand-in for the broker's workflow routes. */
function createBroker() {
	const steps = new Map<string, { completed: boolean; output?: unknown }>();
	const calls: { path: string; body: Record<string, unknown> }[] = [];
	const transport: WorkflowRuntimeOptions = {
		formatError: formatErrorForStorage,
		post(path, rawBody) {
			const body = JSON.parse(rawBody) as Record<string, unknown>;
			calls.push({ path, body });
			const stepName = body.stepName as string;
			let result: unknown = { success: true };
			if (path === "step/start") {
				const existing = steps.get(stepName);
				result = existing?.completed
					? { alreadyCompleted: true, output: existing.output }
					: { alreadyCompleted: false };
				steps.set(stepName, existing ?? { completed: false });
			} else if (path === "step/complete") {
				steps.set(stepName, { completed: true, output: body.output });
			}
			return Promise.resolve({
				ok: true,
				json: () => Promise.resolve(result),
				text: () => Promise.resolve(""),
			});
		},
	};
	const completedSteps = () =>
		Object.fromEntries(
			[...steps]
				.filter(([, step]) => step.completed)
				.map(([name, step]) => [name, step.output]),
		);
	const count = (path: string) =>
		calls.filter((call) => call.path === path).length;
	return { transport, steps, calls, completedSteps, count };
}

/** Dispatches like the broker until the workflow stops suspending. */
async function drive(
	runtime: WorkflowRuntime,
	workflow: Workflow,
	broker: ReturnType<typeof createBroker>,
	resume: (broker: ReturnType<typeof createBroker>) => WorkflowResume,
) {
	const results: unknown[] = [];
	for (let i = 0; i < 10; i++) {
		const result = await runtime.executeWorkflow(
			"exec",
			workflow,
			{ n: 1 },
			{},
			0,
			undefined,
			resume(broker),
		);
		results.push(result);
		if (!runtime.isSuspended(result)) {
			break;
		}
	}
	return results;
}

const threeSteps =
	(ran: string[]): Workflow =>
	async ({ step }) => {
		const a = await step.run("a", () => {
			ran.push("a");
			return 1;
		});
		const b = await step.run("b", () => {
			ran.push("b");
			return a + 1;
		});
		const c = await step.run("c", () => {
			ran.push("c");
			return b + 1;
		});
		return c * 10;
	};

describe("createWorkflowRuntime", () => {
	it.each([
		[
			"with completed steps in the dispatch",
			(broker: ReturnType<typeof createBroker>) => ({
				suspendable: true,
				completedSteps: broker.completedSteps(),
			}),
		],
		[
			"answering completed steps from step/start",
			() => ({ suspendable: true }),
		],
	])("runs one new step per invocation %s", async (_name, resume) => {
		const broker = createBroker();
		const runtime = createWorkflowRuntime(broker.transport);
		const ran: string[] = [];

		const results = await drive(runtime, threeSteps(ran), broker, resume);

		expect(ran).toEqual(["a", "b", "c"]);
		expect(results).toHaveLength(3);
		expect(results.slice(0, 2).every((r) => runtime.isSuspended(r))).toBe(true);
		expect(results[2]).toBe(30);
		expect(broker.count("complete")).toBe(1);
	});

	it("runs the whole workflow in one invocation without suspendable", async () => {
		const broker = createBroker();
		const runtime = createWorkflowRuntime(broker.transport);
		const ran: string[] = [];

		const results = await drive(runtime, threeSteps(ran), broker, () => ({}));

		expect(results).toEqual([30]);
		expect(ran).toEqual(["a", "b", "c"]);
	});

	it("suspends a sleep until its resume time and keeps the resume time on early replays", async () => {
		const broker = createBroker();
		const runtime = createWorkflowRuntime(broker.transport);
		const workflow: Workflow = async ({ step }) => {
			await step.sleep(60_000);
			return "woke";
		};
		const run = () =>
			runtime.executeWorkflow("exec", workflow, undefined, {}, 0, undefined, {
				suspendable: true,
				completedSteps: broker.completedSteps(),
			});

		const first = await run();
		expect(runtime.isSuspended(first)).toBe(true);
		const resumeAt = (first as { resumeAt: number }).resumeAt;
		expect(resumeAt).toBeGreaterThan(Date.now() + 50_000);
		expect(broker.steps.get("__sleep_0")).toEqual({
			completed: true,
			output: { sleptMs: 60_000, resumeAt },
		});

		expect(await run()).toMatchObject({ resumeAt });

		broker.steps.set("__sleep_0", {
			completed: true,
			output: { sleptMs: 60_000, resumeAt: Date.now() - 1 },
		});
		expect(await run()).toBe("woke");
	});

	it("keeps suspending when user code catches the suspension", async () => {
		const broker = createBroker();
		const runtime = createWorkflowRuntime(broker.transport);
		const ran: string[] = [];
		const results = await drive(
			runtime,
			async ({ step }) => {
				await step.run("a", () => ran.push("a"));
				try {
					await step.run("b", () => ran.push("b"));
				} catch {
					// swallowed by user code
				}
				await step.run("c", () => ran.push("c"));
				return "done";
			},
			broker,
			(b) => ({ suspendable: true, completedSteps: b.completedSteps() }),
		);

		expect(ran).toEqual(["a", "b", "c"]);
		expect(results.at(-1)).toBe("done");
	});

	it("records retries and fails the workflow once they run out", async () => {
		const broker = createBroker();
		const runtime = createWorkflowRuntime(broker.transport);
		const failure = new Error("boom", { cause: "upstream" });

		await expect(
			runtime.executeWorkflow(
				"exec",
				({ step }) =>
					step.run(
						"a",
						() => {
							throw failure;
						},
						{ retries: 0 },
					),
				undefined,
				{},
				0,
				undefined,
				{ suspendable: true },
			),
		).rejects.toBe(failure);

		const fail = broker.calls.find((call) => call.path === "fail");
		expect(fail?.body.error).toBe(formatErrorForStorage(failure));
		expect(String(fail?.body.error)).toContain("Caused by: upstream");
		expect(broker.count("step/fail")).toBe(1);
	});

	it("passes the context to onError when the workflow fails", async () => {
		const broker = createBroker();
		const runtime = createWorkflowRuntime(broker.transport);
		const seen: unknown[] = [];

		await expect(
			runtime.executeWorkflow(
				"exec",
				() => Promise.reject(new Error("nope")),
				{ n: 1 },
				{ E: 1 },
				0,
				(error, context) => {
					seen.push(error.message, context.input, context.env);
				},
			),
		).rejects.toThrow("nope");
		expect(seen).toEqual(["nope", { n: 1 }, { E: 1 }]);
	});

	it("logs step lifecycle in the step's log context", async () => {
		const broker = createBroker();
		const contexts: string[] = [];
		const runtime = createWorkflowRuntime({
			...broker.transport,
			withLogContext: (context, fn) => {
				contexts.push(`${context.stepName}#${String(context.attempt)}`);
				return fn();
			},
		});
		const originalInfo = console.info;
		console.info = () => {};
		try {
			await runtime.executeWorkflow(
				"exec",
				({ step }) => step.run("a", () => 1),
				undefined,
				{},
			);
		} finally {
			console.info = originalInfo;
		}
		expect(contexts).toEqual(["a#1", "a#1", "a#1"]);
	});

	it("serializes to source that runs on its own", async () => {
		const broker = createBroker();
		const serialized = runInNewContext(
			`${FORMAT_ERROR_FOR_STORAGE_JS}\n${WORKFLOW_STEP_RUNTIME_JS}\n({ createWorkflowRuntime, formatErrorForStorage })`,
			{ Symbol, Date, JSON, Object, Promise, Error, Set, String, Math },
		) as {
			createWorkflowRuntime: typeof createWorkflowRuntime;
			formatErrorForStorage: typeof formatErrorForStorage;
		};
		expect(serialized.formatErrorForStorage(new Error("x"))).toContain(
			"Error: x",
		);
		const runtime = serialized.createWorkflowRuntime({
			...broker.transport,
			formatError: serialized.formatErrorForStorage,
		});
		const ran: string[] = [];

		const results = await drive(runtime, threeSteps(ran), broker, (b) => ({
			suspendable: true,
			completedSteps: b.completedSteps(),
		}));

		expect(results.at(-1)).toBe(30);
		expect(runtime.isSuspended(results[0])).toBe(true);
		expect(
			createWorkflowRuntime(broker.transport).isSuspended(results[0]),
		).toBe(true);
	});
});
