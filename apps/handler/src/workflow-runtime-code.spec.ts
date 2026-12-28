import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import { WORKFLOW_RUNTIME_CODE } from "./workflow-runtime-code.js";

type StepFn = () => Promise<unknown>;
interface Step {
	run: (name: string, fn: StepFn) => Promise<unknown>;
	sleep: (ms: number) => Promise<void>;
}
type WorkflowFn = (context: { input: unknown; step: Step }) => Promise<unknown>;
type ExecuteWorkflow = (
	executionId: string,
	workflowFn: WorkflowFn,
	input: unknown,
	env: unknown,
	service: unknown,
	endpoint: string,
	defaultRetries: number | undefined,
	onError: ((error: Error, context: unknown) => unknown) | undefined,
	resume?: { suspendable: boolean; completedSteps?: Record<string, unknown> },
	dispatch?: string | null,
) => Promise<unknown>;

const SUSPENDED = Symbol.for("ploy.workflow.suspended");

function loadRuntime(): ExecuteWorkflow {
	const source = WORKFLOW_RUNTIME_CODE.split("\n")
		.filter((line) => !line.trimStart().startsWith("import "))
		.join("\n")
		.replace(/export (async )?function/g, "$1function");
	return runInNewContext(`${source}\nexecuteWorkflow`, {
		runWithWorkflowLogContext: (_context: unknown, fn: () => unknown) => fn(),
		console: { info() {}, warn() {}, error() {} },
		AbortSignal,
		Symbol,
		Date,
		JSON,
		Object,
		Promise,
		Error,
		Set,
		String,
		Math,
		setTimeout,
	}) as ExecuteWorkflow;
}

/** In-memory stand-in for the broker's workflow step routes. */
function createBroker(options: { failComplete?: boolean } = {}) {
	const steps = new Map<string, { completed: boolean; output?: unknown }>();
	const calls: string[] = [];
	const execution = { status: "running" };
	const service = {
		fetch(url: string, init: { body: string }) {
			const path = url.slice("workflow/".length);
			const body = JSON.parse(init.body) as {
				stepName?: string;
				output?: unknown;
			};
			calls.push(path);
			if (path === "fail") {
				execution.status = "failed";
			}
			if (path === "complete") {
				execution.status = "completed";
			}
			let result: unknown = { success: true };
			if (path === "step/start") {
				const existing = steps.get(body.stepName!);
				result = existing?.completed
					? { alreadyCompleted: true, output: existing.output }
					: { alreadyCompleted: false };
				steps.set(body.stepName!, existing ?? { completed: false });
			} else if (path === "step/complete") {
				if (options.failComplete) {
					return Promise.resolve({
						ok: false,
						json: () => Promise.resolve({}),
						text: () => Promise.resolve("output too large"),
					});
				}
				steps.set(body.stepName!, { completed: true, output: body.output });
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
	return { service, steps, calls, completedSteps, execution };
}

async function drive(
	workflow: WorkflowFn,
	broker = createBroker(),
	maxInvocations = 10,
) {
	const executeWorkflow = loadRuntime();
	const results: unknown[] = [];
	for (let i = 0; i < maxInvocations; i++) {
		const result = (await executeWorkflow(
			"exec",
			workflow,
			{ n: 1 },
			{},
			broker.service,
			"workflow/",
			0,
			undefined,
			{ suspendable: true, completedSteps: broker.completedSteps() },
		)) as Record<PropertyKey, unknown> | undefined;
		results.push(result);
		if (!result?.[SUSPENDED]) {
			break;
		}
	}
	return { results, broker };
}

function registerWorkflowRuntimeSuspensionCases() {
	describe("workflow dispatch identity", () => {
		it.each([
			["1700000000000", "1700000000000"],
			[null, undefined],
		])("sends dispatch %j back with every call", async (dispatch, sent) => {
			const broker = createBroker();
			const headers: Record<string, string>[] = [];
			await loadRuntime()(
				"exec",
				async ({ step }) => await step.run("a", async () => 1),
				{},
				{},
				{
					fetch(
						url: string,
						init: { body: string; headers: Record<string, string> },
					) {
						headers.push(init.headers);
						return broker.service.fetch(url, init);
					},
				},
				"workflow/",
				0,
				undefined,
				undefined,
				dispatch,
			);
			expect(broker.calls).toEqual(["step/start", "step/complete", "complete"]);
			expect(headers.map((h) => h["X-Ploy-Workflow-Dispatch"])).toEqual([
				sent,
				sent,
				sent,
			]);
		});

		it("ends quietly when the broker refuses it as replaced", async () => {
			const onError = vi.fn();
			const result = await loadRuntime()(
				"exec",
				async ({ step }) => await step.run("a", async () => 1),
				{},
				{},
				{
					fetch: async () =>
						Response.json(
							{ success: false, error: "Replaced by a later dispatch" },
							{ status: 409 },
						),
				},
				"workflow/",
				0,
				onError,
				{ suspendable: true },
				"1700000000000",
			);

			expect(result).toMatchObject({
				[SUSPENDED]: true,
				resumeAt: expect.any(Number),
			});
			expect(onError).not.toHaveBeenCalled();
		});
	});

	describe("workflow runtime suspension", () => {
		it("runs one new step per invocation", async () => {
			const ran: string[] = [];
			const { results, broker } = await drive(async ({ step }) => {
				const a = (await step.run("a", async () => {
					ran.push("a");
					return 1;
				})) as number;
				const b = (await step.run("b", async () => {
					ran.push("b");
					return a + 1;
				})) as number;
				return b * 10;
			});

			expect(ran).toEqual(["a", "b"]);
			// The first invocation runs a and suspends at b; the second replays a,
			// runs b and finishes.
			expect(results).toHaveLength(2);
			expect(results[1]).toBe(20);
			expect(broker.calls.filter((call) => call === "complete")).toHaveLength(
				1,
			);
			// Replays answer completed steps from the dispatch, not the broker.
			expect(broker.calls.filter((call) => call === "step/start")).toHaveLength(
				2,
			);
		});

		it("asks the broker for completed steps the dispatch left out", async () => {
			const executeWorkflow = loadRuntime();
			const broker = createBroker();
			broker.steps.set("a", { completed: true, output: 5 });
			const output = await executeWorkflow(
				"exec",
				async ({ step }) =>
					(await step.run("a", () => Promise.resolve(0))) as number,
				undefined,
				{},
				broker.service,
				"workflow/",
				0,
				undefined,
				{ suspendable: true },
			);
			expect(output).toBe(5);
		});

		it("suspends on sleep until the resume time", async () => {
			const executeWorkflow = loadRuntime();
			const broker = createBroker();
			const workflow: WorkflowFn = async ({ step }) => {
				await step.sleep(60_000);
				return "woke";
			};
			const run = async () =>
				(await executeWorkflow(
					"exec",
					workflow,
					undefined,
					{},
					broker.service,
					"workflow/",
					0,
					undefined,
					{ suspendable: true, completedSteps: broker.completedSteps() },
				)) as Record<PropertyKey, unknown> | string;

			const first = (await run()) as Record<PropertyKey, unknown>;
			expect(first[SUSPENDED]).toBe(true);
			expect(first.resumeAt).toBeGreaterThan(Date.now() + 50_000);

			const early = (await run()) as Record<PropertyKey, unknown>;
			expect(early[SUSPENDED]).toBe(true);
			expect(early.resumeAt).toBe(first.resumeAt);

			broker.steps.set("__sleep_0", {
				completed: true,
				output: { sleptMs: 60_000, resumeAt: Date.now() - 1 },
			});
			expect(await run()).toBe("woke");
		});

		it("keeps suspending when user code catches the suspension", async () => {
			const ran: string[] = [];
			const { results } = await drive(async ({ step }) => {
				await step.run("a", async () => {
					ran.push("a");
				});
				try {
					await step.run("b", async () => {
						ran.push("b");
					});
				} catch {
					// swallowed by user code
				}
				await step.run("c", async () => {
					ran.push("c");
				});
				return "done";
			});

			expect(ran).toEqual(["a", "b", "c"]);
			expect(results.at(-1)).toBe("done");
		});

		it("holds a workflow when an untyped negative completion acknowledgement cannot prove no commit", async () => {
			const executeWorkflow = loadRuntime();
			const broker = createBroker({ failComplete: true });
			let runs = 0;
			const onError = vi.fn();
			const error = await executeWorkflow(
				"exec",
				async ({ step }) =>
					await step.run("a", () => {
						runs++;
						return Promise.resolve(1);
					}),
				undefined,
				{},
				broker.service,
				"workflow/",
				3,
				onError,
				{ suspendable: true, completedSteps: {} },
			).catch((failure: unknown) => failure);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).name).toBe("WorkflowAcknowledgementError");
			expect(((error as Error).cause as Error).message).toBe(
				"HTTP failure: output too large",
			);
			expect(runs).toBe(1);
			expect(
				broker.calls.filter((call) => call === "step/complete"),
			).toHaveLength(3);
			expect(broker.calls).not.toContain("step/retry");
			expect(broker.calls).not.toContain("step/fail");
			expect(broker.calls).not.toContain("fail");
			expect(broker.calls).not.toContain("complete");
			expect(broker.steps.get("a")).toEqual({ completed: false });
			expect(broker.execution.status).toBe("running");
			expect(onError).not.toHaveBeenCalled();
		});

		it("runs every step in one invocation for a dispatcher without suspension", async () => {
			const executeWorkflow = loadRuntime();
			const broker = createBroker();
			const output = await executeWorkflow(
				"exec",
				async ({ step }) => {
					await step.run("a", () => Promise.resolve(1));
					await step.run("b", () => Promise.resolve(2));
					return "done";
				},
				undefined,
				{},
				broker.service,
				"workflow/",
				0,
				undefined,
			);
			expect(output).toBe("done");
		});
	});
}
registerWorkflowRuntimeSuspensionCases();
