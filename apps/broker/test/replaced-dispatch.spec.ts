// Workflows on the handler's step runtime, while one broker hands them back in
// the middle of a step and another one takes over.

import { DatabaseSync } from "node:sqlite";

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

import { db, WorkflowExecutionStatus } from "@meetploy/db";
import {
	createWorkflowRuntime,
	formatErrorForStorage,
	WORKFLOW_DISPATCH_HEADER,
	type WorkflowRuntimeContext,
} from "@meetploy/shared";

import { createAgent } from "../../../packages/agent-sdk/src/create-agent.js";
import {
	type Broker,
	createScope,
	type HandlerCall,
	killBrokers,
	type Services,
	startBroker,
	startServices,
} from "../src/broker-process.test-helpers.js";
import {
	processWorkflowExecution,
	releaseWorkflowExecutions,
} from "../src/workflow-polling.js";

const ID = "replaced-execution";
const scope = createScope("replaced-dispatch");

interface Workflow {
	handler: (context: never) => unknown;
	onError?: (error: Error, context: never) => unknown;
	input?: unknown;
	env?: unknown;
}

describe("a workflow handed back in the middle of a step", () => {
	let services: Services;
	let broker: Broker;
	/** What the handler answered to the dispatch that was replaced. */
	let replacedAnswer: object | undefined;
	let runs: number;

	const post = async (
		resource: string,
		path: string,
		body: string,
		dispatch?: string,
	) =>
		await fetch(
			`${broker.url}/runtime/${scope.organizationId}/${scope.projectId}/${scope.deploymentId}/${resource}/replaced/${path}`,
			{
				method: "POST",
				headers: dispatch ? { [WORKFLOW_DISPATCH_HEADER]: dispatch } : {},
				body,
			},
		);

	beforeAll(async () => {
		services = await startServices(scope.deploymentHost);
		vi.stubEnv("HANDLER_URL", services.url);
	});

	beforeEach(async () => {
		services.calls.length = 0;
		replacedAnswer = undefined;
		runs = 0;
		await scope.create();
		// Only answers calls: its workflows are dispatched here, so that a test can
		// hand them back without the wait of 30 seconds.
		broker = await startBroker(services, {
			WORKFLOW_POLL_INTERVAL: String(60 * 60_000),
		});
	});

	afterEach(async () => {
		await killBrokers();
		await scope.remove();
	});

	afterAll(() => {
		vi.unstubAllEnvs();
		services.close();
	});

	/**
	 * What a step does that outlasts the shutdown. It ends once the next broker
	 * has started it again, and that second run waits for the handler's answer to
	 * the first dispatch.
	 */
	async function outlastShutdown(): Promise<void> {
		if (++runs === 1) {
			await releaseWorkflowExecutions();
			await killBrokers();
			broker = await startBroker(services);
			await vi.waitFor(() => expect(runs).toBe(2), { timeout: 10_000 });
		} else if (runs === 2) {
			await vi.waitFor(() => expect(replacedAnswer).toBeDefined(), {
				timeout: 10_000,
			});
		}
	}

	/** Runs one invocation and answers for it, as the handler does. */
	async function invoke(workflow: Workflow, { dispatch }: HandlerCall) {
		const runtime = createWorkflowRuntime({
			formatError: formatErrorForStorage,
			post: async (path, body) =>
				await post(`workflow/${scope.workflowId}`, path, body, dispatch),
		});
		try {
			const output = await runtime.executeWorkflow(
				ID,
				workflow.handler as never,
				workflow.input,
				workflow.env,
				0,
				workflow.onError as never,
				{ suspendable: true },
			);
			return runtime.isSuspended(output)
				? { success: true, suspended: true, resumeAt: output.resumeAt }
				: { success: true, output };
		} catch (error) {
			return error instanceof Error &&
				error.name === "WorkflowAcknowledgementError"
				? { success: false, acknowledgementPending: true, error: error.message }
				: { success: false, error: String(error) };
		}
	}

	const read = async () =>
		await db.query.workflowExecution.findFirst({ where: { id: ID } });

	/** Starts the workflow and returns its execution once it has ended. */
	async function run(workflow: Workflow) {
		services.respond = async (call) => {
			const isFirst = runs === 0;
			const answer = await invoke(workflow, call);
			if (isFirst && runs > 0) {
				replacedAnswer = answer;
			}
			return answer;
		};
		await scope.addWorkflows([ID]);
		await processWorkflowExecution((await read())!);
		return await vi.waitFor(
			async () => {
				const execution = await read();
				expect(execution?.completedAt).toBeTruthy();
				return execution;
			},
			{ timeout: 15_000 },
		);
	}

	/** Its handler sends one message through the agent. */
	async function createAgentRun(model: () => Promise<string>) {
		const state = new DatabaseSync(":memory:");
		state.exec(
			"CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, metadata TEXT, expiration INTEGER, encoding TEXT NOT NULL DEFAULT 'text')",
		);
		services.query = (query, params) => state.prepare(query).all(...params);
		const ask = async (path: string, body: object) =>
			(await (
				await post("state/agent", path, JSON.stringify(body))
			).json()) as { value: string | null };
		const answers: string[] = [];
		const errors: string[] = [];
		const agent = createAgent({
			systemPrompt: "Answer.",
			handle: async (_request, _env, { handleMessage }) => {
				await handleMessage({
					userId: "user",
					chatId: "chat",
					platform: "http",
					text: "Question",
					messenger: {
						sendMessage: async () => undefined,
						sendDocument: async () => undefined,
						sendTypingIndicator: async () => undefined,
					},
				});
				return new Response();
			},
			hooks: {
				onRunComplete: async (_context, answer) => {
					answers.push(answer);
				},
				onRunError: async (_context, error) => {
					errors.push(error.message);
				},
			},
		});
		let input: unknown;
		const env = {
			vars: {},
			AI: {
				run: async () => ({
					choices: [{ message: { role: "assistant", content: await model() } }],
				}),
			},
			PLOY_AGENT_STATE: {
				get: async (key: string) => (await ask("get", { key })).value,
				set: async (key: string, value: string) =>
					await ask("set", { key, value }),
				put: async (key: string, value: string) =>
					await ask("set", { key, value }),
				delete: async (key: string) => await ask("delete", { key }),
				update: async (key: string, update: object) =>
					await ask("update", { key, update }),
				list: async (options: object) => await ask("list", options),
			},
			PLOY_AGENT_WORKFLOW: {
				trigger: async (value: unknown) => {
					input = value;
				},
			},
		};
		await agent.fetch?.(
			new Request("http://agent.example.test/"),
			env as never,
			{ waitUntil: () => undefined } as never,
		);
		const workflow = agent.workflows?.ploy_agent_run as Workflow;
		return {
			workflow: { ...workflow, input, env },
			answers,
			errors,
			/** The notes that end a run for good. */
			failures: () =>
				state
					.prepare("SELECT key FROM kv WHERE key LIKE 'agent:failed:%'")
					.all(),
		};
	}

	test("gives one answer when it is an agent's", async () => {
		const agent = await createAgentRun(async () => {
			await outlastShutdown();
			return "Answer";
		});

		const execution = await run(agent.workflow);

		expect(agent.errors).toEqual([]);
		expect(agent.failures()).toEqual([]);
		expect(agent.answers).toEqual(["Answer"]);
		expect(runs).toBe(2);
		expect(execution?.status).toBe(WorkflowExecutionStatus.COMPLETED);
		expect(replacedAnswer).toMatchObject({ success: true, suspended: true });
	});

	test("tells an agent once when its model really fails", async () => {
		const agent = await createAgentRun(async () => {
			await outlastShutdown();
			throw new Error("The model is broken");
		});

		const execution = await run(agent.workflow);

		expect(agent.errors).toEqual(["The model is broken"]);
		expect(agent.failures()).toHaveLength(1);
		expect(agent.answers).toEqual([]);
		expect(runs).toBe(2);
		expect(execution?.status).toBe(WorkflowExecutionStatus.FAILED);
	});

	test("finishes once", async () => {
		const sent: string[] = [];
		const onError = vi.fn();

		const execution = await run({
			handler: async ({ step }: WorkflowRuntimeContext<unknown, unknown>) => {
				const result = await step.run("slow", async () => {
					await outlastShutdown();
					return "Result";
				});
				await step.run("send", () => sent.push(result));
				return result;
			},
			onError,
		});

		expect(sent).toEqual(["Result"]);
		expect(onError).not.toHaveBeenCalled();
		expect(runs).toBe(2);
		expect(execution).toMatchObject({
			status: WorkflowExecutionStatus.COMPLETED,
			output: "Result",
			errorMessage: null,
		});
		expect(replacedAnswer).toMatchObject({ success: true, suspended: true });
	});
});
