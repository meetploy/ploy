import { runInThisContext } from "node:vm";

import { transformSync } from "esbuild";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	createWorkflowDispatcher,
	createWorkflowHandlers,
	startWorkflowResumePolling,
} from "@/services/workflow-service.js";
import { openDatabase, type SqliteDatabase } from "@/utils/sqlite-db.js";

import { WORKFLOW_RUNTIME_CODE } from "@meetploy/shared";

/**
 * The emulator's workflow runtime module (WORKFLOW_RUNTIME_CODE, as the worker
 * wrapper bundles it) running against the mock server's workflow routes and
 * dispatcher, end to end.
 */

const SCHEMA = `
CREATE TABLE workflow_executions (
  id TEXT PRIMARY KEY,
  workflow_name TEXT NOT NULL,
  status TEXT DEFAULT 'pending',
  input TEXT,
  output TEXT,
  error TEXT,
  started_at INTEGER,
  completed_at INTEGER,
  created_at INTEGER DEFAULT (strftime('%s', 'now')),
  dispatched_at INTEGER,
  resume_at INTEGER,
  dispatch_url TEXT
);
CREATE TABLE workflow_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  execution_id TEXT NOT NULL,
  step_name TEXT NOT NULL,
  step_index INTEGER NOT NULL,
  status TEXT DEFAULT 'pending',
  output TEXT,
  error TEXT,
  duration_ms INTEGER,
  attempt INTEGER,
  max_retries INTEGER,
  created_at INTEGER DEFAULT (strftime('%s', 'now')),
  UNIQUE (execution_id, step_name, step_index)
);
`;

const MOCK_URL = "http://mock";
const WORKER_URL = "http://worker";

interface StepContext {
	run: <T>(name: string, fn: () => T) => Promise<T>;
	sleep: (ms: number) => Promise<void>;
}
type WorkflowFn = (context: { input: unknown; step: StepContext }) => unknown;
interface RuntimeModule {
	executeWorkflow: (
		executionId: string,
		workflowFn: WorkflowFn,
		input: unknown,
		env: unknown,
		serviceUrl: string,
		defaultRetries: number,
		onError: undefined,
		resume?: { suspendable?: boolean },
	) => Promise<unknown>;
	isWorkflowSuspended: (value: unknown) => value is { resumeAt: number | null };
}

function loadRuntime(): RuntimeModule {
	const { code } = transformSync(WORKFLOW_RUNTIME_CODE, {
		loader: "ts",
		format: "cjs",
	});
	const module = { exports: {} };
	const load = runInThisContext(`(function (exports, module) {${code}\n})`) as (
		exports: object,
		module: { exports: object },
	) => void;
	load(module.exports, module);
	return module.exports as RuntimeModule;
}

describe("emulator workflow suspension", () => {
	let db: SqliteDatabase;
	let app: Hono;
	let invocations: number;
	let interval: NodeJS.Timeout | undefined;

	function setup(workflowFn: WorkflowFn, options: { legacy?: boolean } = {}) {
		const runtime = loadRuntime();
		const dispatcher = createWorkflowDispatcher(db, WORKER_URL);
		const handlers = createWorkflowHandlers(db, dispatcher);
		app = new Hono();
		app.post("/workflow/trigger", handlers.triggerHandler);
		app.post("/workflow/status", handlers.statusHandler);
		app.post("/workflow/step/start", handlers.stepStartHandler);
		app.post("/workflow/step/retry", handlers.stepRetryHandler);
		app.post("/workflow/step/complete", handlers.stepCompleteHandler);
		app.post("/workflow/step/fail", handlers.stepFailHandler);
		app.post("/workflow/complete", handlers.completeHandler);
		app.post("/workflow/fail", handlers.failHandler);
		interval = startWorkflowResumePolling(db, dispatcher, 50);

		// Mirrors the worker wrapper's workflow route.
		const worker = async (request: Request): Promise<Response> => {
			invocations++;
			const output = await runtime.executeWorkflow(
				request.headers.get("X-Ploy-Execution-Id") ?? "",
				workflowFn,
				await request.json(),
				{},
				MOCK_URL,
				0,
				undefined,
				options.legacy
					? undefined
					: {
							suspendable:
								request.headers.get("X-Ploy-Workflow-Suspendable") === "true",
						},
			);
			return Response.json(
				runtime.isWorkflowSuspended(output)
					? { success: true, suspended: true, resumeAt: output.resumeAt }
					: { success: true },
			);
		};
		vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
			url === WORKER_URL
				? worker(new Request(url, init))
				: app.request(url.slice(MOCK_URL.length), init),
		);
	}

	async function trigger(input: unknown): Promise<string> {
		const response = await app.request("/workflow/trigger", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ workflowName: "wf", input }),
		});
		return ((await response.json()) as { executionId: string }).executionId;
	}

	function execution(id: string) {
		return db
			.prepare(
				`SELECT status, output, resume_at FROM workflow_executions WHERE id = ?`,
			)
			.get(id) as {
			status: string;
			output: string | null;
			resume_at: number | null;
		};
	}

	beforeEach(() => {
		db = openDatabase(":memory:");
		db.exec(SCHEMA);
		invocations = 0;
	});

	afterEach(() => {
		clearInterval(interval);
		vi.unstubAllGlobals();
		db.close();
	});

	const threeSteps: WorkflowFn = async ({ input, step }) => {
		const a = await step.run("a", () => (input as { n: number }).n);
		const b = await step.run("b", () => a + 1);
		const c = await step.run("c", () => b + 1);
		return { c };
	};

	test("runs one invocation per step", async () => {
		setup(threeSteps);
		const id = await trigger({ n: 1 });

		await vi.waitFor(() => {
			expect(execution(id).status).toBe("completed");
		});
		expect(JSON.parse(execution(id).output ?? "null")).toEqual({ c: 3 });
		expect(invocations).toBe(3);
	});

	test("a runtime without suspension runs the workflow in one invocation", async () => {
		setup(threeSteps, { legacy: true });
		const id = await trigger({ n: 1 });

		await vi.waitFor(() => {
			expect(execution(id).status).toBe("completed");
		});
		expect(invocations).toBe(1);
	});

	test("step.sleep suspends until resume_at and then resumes", async () => {
		setup(async ({ step }) => {
			await step.run("before", () => 1);
			await step.sleep(400);
			return await step.run("after", () => "woke");
		});
		const startedAt = Date.now();
		const id = await trigger({});

		await vi.waitFor(() => {
			expect(execution(id).resume_at).not.toBeNull();
		});
		const resumeAt = execution(id).resume_at ?? 0;
		expect(resumeAt).toBeGreaterThanOrEqual(startedAt + 400);
		const invocationsWhileSleeping = invocations;
		expect(execution(id).status).toBe("running");

		await vi.waitFor(
			() => {
				expect(execution(id).status).toBe("completed");
			},
			{ timeout: 3000 },
		);
		expect(Date.now()).toBeGreaterThanOrEqual(resumeAt);
		expect(execution(id).resume_at).toBeNull();
		expect(invocations).toBe(invocationsWhileSleeping + 1);
		expect(JSON.parse(execution(id).output ?? "null")).toBe("woke");
	});
});
