import { randomUUID } from "node:crypto";

import Database from "better-sqlite3";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	createWorkflowHandlers,
	startStalledWorkflowRecovery,
} from "./workflow-service.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workflow_executions (
  id TEXT PRIMARY KEY,
  workflow_name TEXT NOT NULL,
  status TEXT DEFAULT 'pending',
  input TEXT,
  output TEXT,
  error TEXT,
  started_at INTEGER,
  completed_at INTEGER,
  created_at INTEGER DEFAULT (strftime('%s', 'now'))
);

CREATE TABLE IF NOT EXISTS workflow_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  execution_id TEXT NOT NULL,
  step_name TEXT NOT NULL,
  step_index INTEGER NOT NULL,
  status TEXT DEFAULT 'pending',
  output TEXT,
  error TEXT,
  duration_ms INTEGER,
  created_at INTEGER DEFAULT (strftime('%s', 'now')),
  FOREIGN KEY (execution_id) REFERENCES workflow_executions(id)
);
`;

function createTestApp(db: Database.Database) {
	const handlers = createWorkflowHandlers(db);
	const app = new Hono();
	app.post("/workflow/trigger", handlers.triggerHandler);
	app.post("/workflow/status", handlers.statusHandler);
	app.post("/workflow/step/start", handlers.stepStartHandler);
	app.post("/workflow/step/complete", handlers.stepCompleteHandler);
	app.post("/workflow/step/fail", handlers.stepFailHandler);
	app.post("/workflow/complete", handlers.completeHandler);
	app.post("/workflow/fail", handlers.failHandler);
	return app;
}

function post(app: Hono, path: string, body: unknown) {
	return app.request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

describe("workflow step idempotency and resume", () => {
	let db: Database.Database;
	let app: Hono;

	beforeEach(() => {
		db = new Database(":memory:");
		db.exec(SCHEMA);
		app = createTestApp(db);
	});

	afterEach(() => {
		db.close();
	});

	function insertExecution(
		id: string,
		opts: {
			status?: string;
			workflowName?: string;
			input?: unknown;
			startedAt?: number;
		} = {},
	) {
		const now = Math.floor(Date.now() / 1000);
		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
		).run(
			id,
			opts.workflowName ?? "test_workflow",
			opts.status ?? "running",
			opts.input ? JSON.stringify(opts.input) : null,
			opts.startedAt ?? now,
			now,
		);
	}

	function insertStep(
		executionId: string,
		stepName: string,
		stepIndex: number,
		opts: { status?: string; output?: unknown; error?: string } = {},
	) {
		const now = Math.floor(Date.now() / 1000);
		db.prepare(
			`INSERT INTO workflow_steps (execution_id, step_name, step_index, status, output, error, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		).run(
			executionId,
			stepName,
			stepIndex,
			opts.status ?? "running",
			opts.output ? JSON.stringify(opts.output) : null,
			opts.error ?? null,
			now,
		);
	}

	test("completed step returns cached output (idempotency)", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);
		insertStep(executionId, "step_1", 0, {
			status: "completed",
			output: { result: 42 },
		});

		const res = await post(app, "/workflow/step/start", {
			executionId,
			stepName: "step_1",
			stepIndex: 0,
		});

		const body = (await res.json()) as {
			success: boolean;
			alreadyCompleted: boolean;
			output: unknown;
		};
		expect(body.success).toBe(true);
		expect(body.alreadyCompleted).toBe(true);
		expect(body.output).toEqual({ result: 42 });
	});

	test("running step is reset and returned as not completed (resume after crash)", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);
		insertStep(executionId, "step_2", 1, { status: "running" });

		const res = await post(app, "/workflow/step/start", {
			executionId,
			stepName: "step_2",
			stepIndex: 1,
		});

		const body = (await res.json()) as {
			success: boolean;
			alreadyCompleted: boolean;
		};
		expect(body.success).toBe(true);
		expect(body.alreadyCompleted).toBe(false);

		// Verify the step was reset to running with error cleared
		const step = db
			.prepare(
				`SELECT status, error FROM workflow_steps WHERE execution_id = ? AND step_name = ?`,
			)
			.get(executionId, "step_2") as { status: string; error: string | null };
		expect(step.status).toBe("running");
		expect(step.error).toBeNull();
	});

	test("failed step is reset and returned as not completed (resume after crash)", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);
		insertStep(executionId, "step_3", 2, {
			status: "failed",
			error: "previous error",
		});

		const res = await post(app, "/workflow/step/start", {
			executionId,
			stepName: "step_3",
			stepIndex: 2,
		});

		const body = (await res.json()) as {
			success: boolean;
			alreadyCompleted: boolean;
		};
		expect(body.success).toBe(true);
		expect(body.alreadyCompleted).toBe(false);

		// Verify the step was reset with error cleared
		const step = db
			.prepare(
				`SELECT status, error FROM workflow_steps WHERE execution_id = ? AND step_name = ?`,
			)
			.get(executionId, "step_3") as { status: string; error: string | null };
		expect(step.status).toBe("running");
		expect(step.error).toBeNull();
	});

	test("new step is created when none exists", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		const res = await post(app, "/workflow/step/start", {
			executionId,
			stepName: "new_step",
			stepIndex: 0,
		});

		const body = (await res.json()) as {
			success: boolean;
			alreadyCompleted: boolean;
		};
		expect(body.success).toBe(true);
		expect(body.alreadyCompleted).toBe(false);

		const step = db
			.prepare(
				`SELECT status FROM workflow_steps WHERE execution_id = ? AND step_name = ?`,
			)
			.get(executionId, "new_step") as { status: string };
		expect(step.status).toBe("running");
	});

	test("full workflow replay: completed steps skipped, pending steps re-execute", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		// Steps 0-4 already completed from a previous run
		for (let i = 0; i < 5; i++) {
			insertStep(executionId, `step_${i}`, i, {
				status: "completed",
				output: { value: i * 10 },
			});
		}
		// Step 5 was running when the worker crashed
		insertStep(executionId, "step_5", 5, { status: "running" });

		// Simulate replay: step.run() for each step
		for (let i = 0; i < 10; i++) {
			const res = await post(app, "/workflow/step/start", {
				executionId,
				stepName: `step_${i}`,
				stepIndex: i,
			});

			const body = (await res.json()) as {
				success: boolean;
				alreadyCompleted: boolean;
				output?: unknown;
			};
			expect(body.success).toBe(true);

			if (i < 5) {
				// Steps 0-4 should be cached
				expect(body.alreadyCompleted).toBe(true);
				expect(body.output).toEqual({ value: i * 10 });
			} else {
				// Steps 5-9 should need execution
				expect(body.alreadyCompleted).toBe(false);
			}

			// Simulate completing the non-cached steps
			if (!body.alreadyCompleted) {
				await post(app, "/workflow/step/complete", {
					executionId,
					stepName: `step_${i}`,
					stepIndex: i,
					output: { value: i * 10 },
					durationMs: 50,
				});
			}
		}

		// Verify all 10 steps are completed
		const steps = db
			.prepare(
				`SELECT step_name, status FROM workflow_steps WHERE execution_id = ? ORDER BY step_index`,
			)
			.all(executionId) as Array<{ step_name: string; status: string }>;
		expect(steps).toHaveLength(10);
		for (const step of steps) {
			expect(step.status).toBe("completed");
		}
	});
});

describe("stalled workflow recovery", () => {
	let db: Database.Database;

	beforeEach(() => {
		db = new Database(":memory:");
		db.exec(SCHEMA);
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		db.close();
	});

	test("recovers workflows that have been running longer than the stall timeout", async () => {
		const fetchSpy = vi.fn().mockResolvedValue(new Response("ok"));
		vi.stubGlobal("fetch", fetchSpy);

		// Insert a workflow that started 45 minutes ago (well past the 30-min default timeout)
		const executionId = randomUUID();
		const fortyFiveMinutesAgo = Math.floor(Date.now() / 1000) - 2700;
		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
			 VALUES (?, ?, 'running', ?, ?, ?)`,
		).run(
			executionId,
			"stalled_workflow",
			JSON.stringify({ data: 1 }),
			fortyFiveMinutesAgo,
			fortyFiveMinutesAgo,
		);

		// Insert a running step that should be reset
		db.prepare(
			`INSERT INTO workflow_steps (execution_id, step_name, step_index, status, created_at)
			 VALUES (?, ?, ?, 'running', ?)`,
		).run(executionId, "stuck_step", 0, fortyFiveMinutesAgo);

		const interval = startStalledWorkflowRecovery(
			db,
			"http://localhost:9999",
			100,
		);

		// Advance fake timers to trigger one polling cycle
		await vi.advanceTimersByTimeAsync(200);
		clearInterval(interval);

		// The stuck step should have been reset to pending
		const step = db
			.prepare(
				`SELECT status FROM workflow_steps WHERE execution_id = ? AND step_name = ?`,
			)
			.get(executionId, "stuck_step") as { status: string };
		expect(step.status).toBe("pending");

		// The execution should have a fresh started_at (re-dispatched)
		const execution = db
			.prepare(`SELECT started_at FROM workflow_executions WHERE id = ?`)
			.get(executionId) as { started_at: number };
		expect(execution.started_at).toBeGreaterThan(fortyFiveMinutesAgo);

		// fetch should have been called to re-dispatch the workflow
		expect(fetchSpy).toHaveBeenCalledWith(
			"http://localhost:9999",
			expect.objectContaining({
				method: "POST",
				headers: expect.objectContaining({
					"X-Ploy-Workflow-Execution": "true",
					"X-Ploy-Workflow-Name": "stalled_workflow",
					"X-Ploy-Execution-Id": executionId,
				}),
			}),
		);
	});

	test("does not recover workflows that are still within the stall timeout", async () => {
		const fetchSpy = vi.fn().mockResolvedValue(new Response("ok"));
		vi.stubGlobal("fetch", fetchSpy);

		// Insert a workflow that started 1 minute ago (within the 30-min default timeout)
		const executionId = randomUUID();
		const oneMinuteAgo = Math.floor(Date.now() / 1000) - 60;
		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
			 VALUES (?, ?, 'running', ?, ?, ?)`,
		).run(executionId, "recent_workflow", null, oneMinuteAgo, oneMinuteAgo);

		const interval = startStalledWorkflowRecovery(
			db,
			"http://localhost:9999",
			100,
		);

		// Advance fake timers to trigger one polling cycle
		await vi.advanceTimersByTimeAsync(200);
		clearInterval(interval);

		// fetch should NOT have been called
		expect(fetchSpy).not.toHaveBeenCalled();

		// Status should still be running (not reset)
		const execution = db
			.prepare(`SELECT status FROM workflow_executions WHERE id = ?`)
			.get(executionId) as { status: string };
		expect(execution.status).toBe("running");
	});

	test("does not recover completed or failed workflows", async () => {
		const fetchSpy = vi.fn().mockResolvedValue(new Response("ok"));
		vi.stubGlobal("fetch", fetchSpy);

		const fortyFiveMinutesAgo = Math.floor(Date.now() / 1000) - 2700;

		// Insert a completed workflow (old enough to be past stall threshold)
		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
			 VALUES (?, ?, 'completed', null, ?, ?)`,
		).run(
			randomUUID(),
			"done_workflow",
			fortyFiveMinutesAgo,
			fortyFiveMinutesAgo,
		);

		// Insert a failed workflow (old enough to be past stall threshold)
		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
			 VALUES (?, ?, 'failed', null, ?, ?)`,
		).run(
			randomUUID(),
			"failed_workflow",
			fortyFiveMinutesAgo,
			fortyFiveMinutesAgo,
		);

		const interval = startStalledWorkflowRecovery(
			db,
			"http://localhost:9999",
			100,
		);

		// Advance fake timers to trigger one polling cycle
		await vi.advanceTimersByTimeAsync(200);
		clearInterval(interval);

		// fetch should NOT have been called
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});
