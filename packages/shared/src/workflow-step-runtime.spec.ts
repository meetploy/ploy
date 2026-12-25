import { runInNewContext } from "node:vm";

import { describe, expect, it, afterEach, vi } from "vitest";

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
afterEach(() => {
	vi.useRealTimers();
});
describe("durable suspension acknowledgement safety", () => {
	it("retains the persisted wake deadline when a sleep completion reply is lost", async () => {
		vi.useFakeTimers();
		const broker = createBroker();
		let lost = false;
		const runtime = createWorkflowRuntime({
			...broker.transport,
			post: async (path, body) => {
				const response = await broker.transport.post(path, body);
				if (path === "step/complete" && !lost) {
					lost = true;
					throw new Error("reply lost after commit");
				}
				return response;
			},
		});
		const started = Date.now();
		const result = runtime.executeWorkflow(
			"exec",
			({ step }) => step.sleep(60000),
			{},
			{},
			0,
			undefined,
			{ suspendable: true },
		);
		await vi.runAllTimersAsync();
		const output = await result;
		expect(runtime.isSuspended(output)).toBe(true);
		expect((output as { resumeAt: number }).resumeAt).toBe(started + 60000);
		const completions = broker.calls.filter(
			(call) => call.path === "step/complete",
		);
		expect(completions).toHaveLength(2);
		expect(completions[0].body).toEqual(completions[1].body);
		expect(Date.now() - started).toBe(100);
		expect(broker.count("fail")).toBe(0);
	});
	it.each(["step", "sleep"])(
		"exhausted %s completion acknowledgement cannot turn into suspension or failure",
		async (kind) => {
			vi.useFakeTimers();
			const broker = createBroker();
			const paths: string[] = [];
			const runtime = createWorkflowRuntime({
				...broker.transport,
				post: async (path, body) => {
					paths.push(path);
					return path === "step/complete"
						? new Response("unavailable", { status: 503 })
						: await broker.transport.post(path, body);
				},
			});
			const callback = vi.fn(() => "effect succeeded");
			const onError = vi.fn();
			const result = runtime
				.executeWorkflow(
					"exec",
					async ({ step }) => {
						try {
							if (kind === "step") {
								await step.run("effect", callback, { retries: false });
							} else {
								await step.sleep(60000);
							}
						} catch {
							/* Even a caught acknowledgement error must keep the invocation uncertain. */
						}
						return "caught";
					},
					{},
					{},
					0,
					onError,
					{ suspendable: true },
				)
				.catch((error: unknown) => error);
			await vi.runAllTimersAsync();
			const error = await result;
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).name).toBe("WorkflowAcknowledgementError");
			expect(runtime.isSuspended(error)).toBe(false);
			expect(paths.filter((path) => path === "step/complete")).toHaveLength(3);
			expect(
				paths.filter(
					(path) =>
						path === "fail" || path === "step/fail" || path === "complete",
				),
			).toHaveLength(0);
			expect(callback).toHaveBeenCalledTimes(kind === "step" ? 1 : 0);
			expect(onError).not.toHaveBeenCalled();
		},
	);
});
it("preserves durable sleep deadlines beyond the process-local timer limit", async () => {
	const broker = createBroker();
	const runtime = createWorkflowRuntime(broker.transport);
	const durationMs = 365 * 24 * 60 * 60 * 1000;
	const started = Date.now();
	const output = await runtime.executeWorkflow(
		"exec",
		({ step }) => step.sleep(durationMs),
		{},
		{},
		0,
		undefined,
		{ suspendable: true },
	);
	expect(runtime.isSuspended(output)).toBe(true);
	expect((output as { resumeAt: number }).resumeAt).toBeGreaterThanOrEqual(
		started + durationMs,
	);
	expect(broker.count("fail")).toBe(0);
});
function registerAcknowledgementProtocolCases() {
	it("preserves the exact HTTP rejection body without treating a negative response as proof of no commit", async () => {
		const broker = createBroker();
		const body = JSON.stringify({ success: false, error: "output too large" });
		const paths: string[] = [];
		const callback = vi.fn(async () => "side effect succeeded");
		const onError = vi.fn();
		const runtime = createWorkflowRuntime({
			...broker.transport,
			post: async (path, value) => {
				paths.push(path);
				return path === "step/complete"
					? new Response(body, { status: 400 })
					: await broker.transport.post(path, value);
			},
		});
		const error = await runtime
			.executeWorkflow(
				"exec",
				({ step }) => step.run("effect", callback, { retries: 3 }),
				{},
				{},
				3,
				onError,
			)
			.catch((failure: unknown) => failure);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).name).toBe("WorkflowAcknowledgementError");
		expect(((error as Error).cause as Error).message).toBe("HTTP 400: " + body);
		expect(callback).toHaveBeenCalledTimes(1);
		expect(paths).toEqual(["step/start", "step/complete"]);
		expect(onError).not.toHaveBeenCalled();
	});
	it("keeps a workflow uncertain when a negative HTTP 500 reply follows a committed step", async () => {
		vi.useFakeTimers();
		const broker = createBroker();
		const callback = vi.fn(async () => "side effect succeeded");
		const onError = vi.fn();
		const errorBody = JSON.stringify({
			success: false,
			error: "database connection lost after commit",
		});
		const runtime = createWorkflowRuntime({
			...broker.transport,
			post: async (path, body) => {
				const result = await broker.transport.post(path, body);
				return path === "step/complete"
					? new Response(errorBody, { status: 500 })
					: result;
			},
		});
		const result = runtime
			.executeWorkflow(
				"exec",
				({ step }) => step.run("effect", callback, { retries: 3 }),
				{},
				{},
				3,
				onError,
			)
			.catch((failure: unknown) => failure);
		await vi.runAllTimersAsync();
		const error = await result;
		expect((error as Error).name).toBe("WorkflowAcknowledgementError");
		expect(((error as Error).cause as Error).message).toBe(
			"HTTP 500: " + errorBody,
		);
		expect(broker.steps.get("effect")).toEqual({
			completed: true,
			output: "side effect succeeded",
		});
		expect(callback).toHaveBeenCalledTimes(1);
		expect(broker.count("step/complete")).toBe(3);
		expect(broker.count("step/retry")).toBe(0);
		expect(broker.count("step/fail")).toBe(0);
		expect(broker.count("fail")).toBe(0);
		expect(broker.count("complete")).toBe(0);
		expect(onError).not.toHaveBeenCalled();
	});
	it("retains the original transport Error object as the acknowledgement cause", async () => {
		vi.useFakeTimers();
		const broker = createBroker();
		const transportError = new Error("original transport fault");
		const callback = vi.fn(async () => "side effect succeeded");
		const runtime = createWorkflowRuntime({
			...broker.transport,
			post: async (path, body) => {
				if (path === "step/complete") {
					throw transportError;
				}
				return await broker.transport.post(path, body);
			},
		});
		const result = runtime
			.executeWorkflow(
				"exec",
				({ step }) => step.run("effect", callback),
				{},
				{},
			)
			.catch((failure: unknown) => failure);
		await vi.runAllTimersAsync();
		const error = await result;
		expect((error as Error).name).toBe("WorkflowAcknowledgementError");
		expect((error as Error).cause).toBe(transportError);
		expect(callback).toHaveBeenCalledTimes(1);
	});
	it("bounds internal response diagnostics without appending request data", async () => {
		const broker = createBroker();
		const runtime = createWorkflowRuntime({
			...broker.transport,
			post: async (path, body) =>
				path === "step/complete"
					? new Response("internal failure " + "x".repeat(20000), {
							status: 400,
						})
					: await broker.transport.post(path, body),
		});
		const error = await runtime
			.executeWorkflow(
				"exec",
				({ step }) =>
					step.run("effect", async () => "done", {
						input: { secret: "request-data-must-not-appear" },
					}),
				{},
				{},
			)
			.catch((failure: unknown) => failure);
		const cause = (error as Error).cause as Error;
		expect(cause.message).toHaveLength(
			"HTTP 400: ".length + 8192 + " [truncated]".length,
		);
		expect(cause.message.endsWith(" [truncated]")).toBe(true);
		expect(cause.message).not.toContain("request-data-must-not-appear");
		expect(broker.count("fail")).toBe(0);
	});
	it("preserves application rejection details without assuming a pre-commit rejection contract", async () => {
		const broker = createBroker();
		const rejection = { success: false, error: "validation rejected" };
		const callback = vi.fn(async () => "done");
		const onError = vi.fn();
		const runtime = createWorkflowRuntime({
			...broker.transport,
			post: async (path, body) =>
				path === "step/complete"
					? Response.json(rejection)
					: await broker.transport.post(path, body),
		});
		const error = await runtime
			.executeWorkflow(
				"exec",
				({ step }) => step.run("effect", callback),
				{},
				{},
				3,
				onError,
			)
			.catch((failure: unknown) => failure);
		expect((error as Error).name).toBe("WorkflowAcknowledgementError");
		expect(((error as Error).cause as Error).message).toBe(
			"Acknowledgement rejected: " + JSON.stringify(rejection),
		);
		expect(callback).toHaveBeenCalledTimes(1);
		expect(broker.count("fail")).toBe(0);
		expect(onError).not.toHaveBeenCalled();
	});
}
describe(
	"workflow acknowledgement rejection protocol",
	registerAcknowledgementProtocolCases,
);

describe("an invocation whose dispatch another one has replaced", () => {
	const REFUSAL = { success: false, error: "Replaced by a later dispatch" };

	/** Runs `workflow` against a broker that refuses `path` with `refusal`. */
	async function runRefused(
		path: string,
		workflow: Workflow,
		{
			refusal = () => Response.json(REFUSAL, { status: 409 }),
			retries = 0,
			suspendable = true,
		} = {},
	) {
		const { transport } = createBroker();
		const paths: string[] = [];
		const onError = vi.fn();
		const runtime = createWorkflowRuntime({
			...transport,
			post: async (called, body) => {
				paths.push(called);
				return called === path ? refusal() : await transport.post(called, body);
			},
		});
		const result = await runtime
			.executeWorkflow("exec", workflow, {}, {}, retries, onError, {
				suspendable,
			})
			.catch((error: unknown) => error);
		return { result, paths, onError, isSuspended: runtime.isSuspended(result) };
	}

	const oneStep: Workflow = ({ step }) => step.run("a", () => "done");
	const failingStep: Workflow = ({ step }) =>
		step.run("a", () => {
			throw new Error("step failed");
		});
	const sleeping: Workflow = ({ step }) => step.sleep(1);

	it.each([
		["a step starts", "step/start", oneStep, {}],
		["a step has a result", "step/complete", oneStep, {}],
		["a step tries again", "step/retry", failingStep, { retries: 1 }],
		["a step fails", "step/fail", failingStep, {}],
		["a sleep starts", "step/start", sleeping, {}],
		["a sleep is recorded", "step/complete", sleeping, {}],
		[
			"a sleep within the invocation ends",
			"step/complete",
			sleeping,
			{ suspendable: false },
		],
		["the workflow completes", "complete", async () => "done", {}],
	])("ends quietly when %s", async (_name, path, workflow, options) => {
		const { result, paths, onError, isSuspended } = await runRefused(
			path,
			workflow,
			options,
		);

		expect(isSuspended).toBe(true);
		// A time, as null asks the dispatcher to go on at once.
		expect((result as { resumeAt: unknown }).resumeAt).toEqual(
			expect.any(Number),
		);
		expect(paths.indexOf(path)).toBe(paths.length - 1);
		expect(onError).not.toHaveBeenCalled();
	});

	it("ends quietly when the failure of the workflow is refused", async () => {
		const { isSuspended, paths, onError } = await runRefused(
			"fail",
			async () => {
				throw new Error("failed outside a step");
			},
		);

		expect(isSuspended).toBe(true);
		expect(paths).toEqual(["fail"]);
		expect(onError).toHaveBeenCalledTimes(1);
	});

	it("does not fail the workflow when a step in onError is refused", async () => {
		const { transport } = createBroker();
		const paths: string[] = [];
		const runtime = createWorkflowRuntime({
			...transport,
			post: async (path) => {
				paths.push(path);
				return Response.json(REFUSAL, { status: 409 });
			},
		});
		const result = await runtime.executeWorkflow(
			"exec",
			() => {
				throw new Error("failed outside a step");
			},
			{},
			{},
			0,
			(_error, { step }) => step.run("report", () => "sent"),
		);

		expect(runtime.isSuspended(result)).toBe(true);
		expect(paths).toEqual(["step/start"]);
	});

	it("looks like a suspension to user code, which cannot go on", async () => {
		const caught: unknown[] = [];
		const { isSuspended, paths } = await runRefused(
			"step/complete",
			async ({ step }) => {
				for (const name of ["a", "b"]) {
					await step
						.run(name, () => name)
						.catch((error: unknown) => caught.push(error));
				}
				await step.sleep(1).catch((error: unknown) => caught.push(error));
				return "done";
			},
		);

		expect(isSuspended).toBe(true);
		expect(caught.map((error) => (error as Error).name)).toEqual([
			"WorkflowSuspension",
			"WorkflowSuspension",
			"WorkflowSuspension",
		]);
		expect(paths).toEqual(["step/start", "step/complete"]);
	});

	it.each([
		["another conflict", { success: false, error: "Conflict" }, 409],
		["a conflict without a body", null, 409],
		["the same text with another status", REFUSAL, 400],
		["the same text with a success status", REFUSAL, 200],
	])("stays uncertain on %s", async (_name, body, status) => {
		const { result, isSuspended, onError } = await runRefused(
			"step/complete",
			oneStep,
			{ refusal: () => Response.json(body, { status }) },
		);

		expect(isSuspended).toBe(false);
		expect((result as Error).name).toBe("WorkflowAcknowledgementError");
		expect(onError).not.toHaveBeenCalled();
	});

	it("stays uncertain on a conflict that is not JSON", async () => {
		const { result } = await runRefused("step/complete", oneStep, {
			refusal: () => new Response(REFUSAL.error, { status: 409 }),
		});

		expect((result as Error).name).toBe("WorkflowAcknowledgementError");
	});
});
