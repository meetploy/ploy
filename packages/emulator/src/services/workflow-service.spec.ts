import { randomUUID } from "node:crypto";

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { openDatabase, type SqliteDatabase } from "@/utils/sqlite-db.js";

import {
	createWorkflowDispatcher,
	createWorkflowHandlers,
	startStalledWorkflowRecovery,
	startWorkflowResumePolling,
	startWorkflowTimeoutEnforcement,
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
  created_at INTEGER DEFAULT (strftime('%s', 'now')),
  dispatched_at INTEGER,
  resume_at INTEGER,
  dispatch_url TEXT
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
  attempt INTEGER,
  max_retries INTEGER,
  created_at INTEGER DEFAULT (strftime('%s', 'now')),
  FOREIGN KEY (execution_id) REFERENCES workflow_executions(id),
  UNIQUE (execution_id, step_name, step_index)
);
`;

function createTestApp(db: SqliteDatabase) {
	const handlers = createWorkflowHandlers(db);
	const app = new Hono();
	app.post("/workflow/trigger", handlers.triggerHandler);
	app.post("/workflow/status", handlers.statusHandler);
	app.post("/workflow/step/start", handlers.stepStartHandler);
	app.post("/workflow/step/retry", handlers.stepRetryHandler);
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
	let db: SqliteDatabase;
	let app: Hono;

	beforeEach(() => {
		db = openDatabase(":memory:");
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
	let db: SqliteDatabase;

	beforeEach(() => {
		db = openDatabase(":memory:");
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

		// Insert a workflow that started 110 minutes ago (past the 100-min default stall timeout)
		const executionId = randomUUID();
		const oneHundredTenMinutesAgo = Math.floor(Date.now() / 1000) - 110 * 60;
		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
			 VALUES (?, ?, 'running', ?, ?, ?)`,
		).run(
			executionId,
			"stalled_workflow",
			JSON.stringify({ data: 1 }),
			oneHundredTenMinutesAgo,
			oneHundredTenMinutesAgo,
		);

		// Insert a running step that should be reset
		db.prepare(
			`INSERT INTO workflow_steps (execution_id, step_name, step_index, status, created_at)
			 VALUES (?, ?, ?, 'running', ?)`,
		).run(executionId, "stuck_step", 0, oneHundredTenMinutesAgo);

		const interval = startStalledWorkflowRecovery(
			db,
			createWorkflowDispatcher(db, "http://localhost:9999"),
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

		// The re-dispatch is recorded, and started_at keeps counting toward the
		// workflow's total timeout.
		const execution = db
			.prepare(
				`SELECT started_at, dispatched_at FROM workflow_executions WHERE id = ?`,
			)
			.get(executionId) as { started_at: number; dispatched_at: number };
		expect(execution.dispatched_at).toBeGreaterThan(oneHundredTenMinutesAgo);
		expect(execution.started_at).toBe(oneHundredTenMinutesAgo);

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

		// Insert a workflow that started 1 minute ago (within the 100-min default stall timeout)
		const executionId = randomUUID();
		const oneMinuteAgo = Math.floor(Date.now() / 1000) - 60;
		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
			 VALUES (?, ?, 'running', ?, ?, ?)`,
		).run(executionId, "recent_workflow", null, oneMinuteAgo, oneMinuteAgo);

		const interval = startStalledWorkflowRecovery(
			db,
			createWorkflowDispatcher(db, "http://localhost:9999"),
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

		const oneHundredTenMinutesAgo = Math.floor(Date.now() / 1000) - 110 * 60;

		// Insert a completed workflow (old enough to be past stall threshold)
		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
			 VALUES (?, ?, 'completed', null, ?, ?)`,
		).run(
			randomUUID(),
			"done_workflow",
			oneHundredTenMinutesAgo,
			oneHundredTenMinutesAgo,
		);

		// Insert a failed workflow (old enough to be past stall threshold)
		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
			 VALUES (?, ?, 'failed', null, ?, ?)`,
		).run(
			randomUUID(),
			"failed_workflow",
			oneHundredTenMinutesAgo,
			oneHundredTenMinutesAgo,
		);

		const interval = startStalledWorkflowRecovery(
			db,
			createWorkflowDispatcher(db, "http://localhost:9999"),
			100,
		);

		// Advance fake timers to trigger one polling cycle
		await vi.advanceTimersByTimeAsync(200);
		clearInterval(interval);

		// fetch should NOT have been called
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	test("uses custom stall timeout when provided", async () => {
		const fetchSpy = vi.fn().mockResolvedValue(new Response("ok"));
		vi.stubGlobal("fetch", fetchSpy);

		// Insert a workflow that started 10 minutes ago
		const executionId = randomUUID();
		const tenMinutesAgo = Math.floor(Date.now() / 1000) - 600;
		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
			 VALUES (?, ?, 'running', null, ?, ?)`,
		).run(executionId, "test_workflow", tenMinutesAgo, tenMinutesAgo);

		// Use a 5-minute stall timeout — should recover
		const interval = startStalledWorkflowRecovery(
			db,
			createWorkflowDispatcher(db, "http://localhost:9999"),
			100,
			300, // 5 minutes
		);

		await vi.advanceTimersByTimeAsync(200);
		clearInterval(interval);

		expect(fetchSpy).toHaveBeenCalled();
	});
});

describe("workflow timeout enforcement", () => {
	let db: SqliteDatabase;

	beforeEach(() => {
		db = openDatabase(":memory:");
		db.exec(SCHEMA);
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
		db.close();
	});

	test("marks workflow as failed when it exceeds the configured timeout", async () => {
		// Insert a workflow that started 15 minutes ago
		const executionId = randomUUID();
		const fifteenMinutesAgo = Math.floor(Date.now() / 1000) - 15 * 60;
		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
			 VALUES (?, ?, 'running', null, ?, ?)`,
		).run(executionId, "slow_workflow", fifteenMinutesAgo, fifteenMinutesAgo);

		// Default workflow timeout is 10 minutes — this should be timed out
		const interval = startWorkflowTimeoutEnforcement(db, 100, {
			perWorkflow: {},
			perWorkflowStep: {},
			defaultTimeoutS: 600, // 10 minutes
			defaultStepTimeoutS: 120, // 2 minutes
		});

		await vi.advanceTimersByTimeAsync(200);
		clearInterval(interval);

		const execution = db
			.prepare(`SELECT status, error FROM workflow_executions WHERE id = ?`)
			.get(executionId) as { status: string; error: string | null };
		expect(execution.status).toBe("failed");
		expect(execution.error).toContain("exceeded timeout");
	});

	test("does not time out workflow that is within its timeout", async () => {
		// Insert a workflow that started 5 minutes ago
		const executionId = randomUUID();
		const fiveMinutesAgo = Math.floor(Date.now() / 1000) - 5 * 60;
		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
			 VALUES (?, ?, 'running', null, ?, ?)`,
		).run(executionId, "fast_workflow", fiveMinutesAgo, fiveMinutesAgo);

		// Default workflow timeout is 10 minutes — 5 minutes should be fine
		const interval = startWorkflowTimeoutEnforcement(db, 100, {
			perWorkflow: {},
			perWorkflowStep: {},
			defaultTimeoutS: 600,
			defaultStepTimeoutS: 120,
		});

		await vi.advanceTimersByTimeAsync(200);
		clearInterval(interval);

		const execution = db
			.prepare(`SELECT status FROM workflow_executions WHERE id = ?`)
			.get(executionId) as { status: string };
		expect(execution.status).toBe("running");
	});

	test("respects per-workflow timeout configuration", async () => {
		// Insert two workflows — one with a custom short timeout, one with default
		const shortTimeoutId = randomUUID();
		const defaultTimeoutId = randomUUID();
		const sevenMinutesAgo = Math.floor(Date.now() / 1000) - 7 * 60;

		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
			 VALUES (?, ?, 'running', null, ?, ?)`,
		).run(shortTimeoutId, "quick_workflow", sevenMinutesAgo, sevenMinutesAgo);

		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
			 VALUES (?, ?, 'running', null, ?, ?)`,
		).run(
			defaultTimeoutId,
			"normal_workflow",
			sevenMinutesAgo,
			sevenMinutesAgo,
		);

		const interval = startWorkflowTimeoutEnforcement(db, 100, {
			perWorkflow: { quick_workflow: 300 }, // 5 min timeout for quick_workflow
			perWorkflowStep: {},
			defaultTimeoutS: 600, // 10 min default
			defaultStepTimeoutS: 120,
		});

		await vi.advanceTimersByTimeAsync(200);
		clearInterval(interval);

		// quick_workflow should be timed out (7 min > 5 min)
		const shortExec = db
			.prepare(`SELECT status FROM workflow_executions WHERE id = ?`)
			.get(shortTimeoutId) as { status: string };
		expect(shortExec.status).toBe("failed");

		// normal_workflow should still be running (7 min < 10 min)
		const defaultExec = db
			.prepare(`SELECT status FROM workflow_executions WHERE id = ?`)
			.get(defaultTimeoutId) as { status: string };
		expect(defaultExec.status).toBe("running");
	});

	test("marks step and workflow as failed when step exceeds timeout", async () => {
		const executionId = randomUUID();
		const now = Math.floor(Date.now() / 1000);
		const fiveMinutesAgo = now - 5 * 60;

		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
			 VALUES (?, ?, 'running', null, ?, ?)`,
		).run(executionId, "step_timeout_wf", fiveMinutesAgo, fiveMinutesAgo);

		// Insert a step that has been running for 5 minutes (past 2 min default step timeout)
		db.prepare(
			`INSERT INTO workflow_steps (execution_id, step_name, step_index, status, created_at)
			 VALUES (?, ?, ?, 'running', ?)`,
		).run(executionId, "slow_step", 0, fiveMinutesAgo);

		const interval = startWorkflowTimeoutEnforcement(db, 100, {
			perWorkflow: {},
			perWorkflowStep: {},
			defaultTimeoutS: 600,
			defaultStepTimeoutS: 120, // 2 minutes
		});

		await vi.advanceTimersByTimeAsync(200);
		clearInterval(interval);

		// The step should be failed
		const step = db
			.prepare(
				`SELECT status, error FROM workflow_steps WHERE execution_id = ? AND step_name = ?`,
			)
			.get(executionId, "slow_step") as {
			status: string;
			error: string | null;
		};
		expect(step.status).toBe("failed");
		expect(step.error).toContain("exceeded timeout");

		// The workflow should also be failed
		const execution = db
			.prepare(`SELECT status, error FROM workflow_executions WHERE id = ?`)
			.get(executionId) as { status: string; error: string | null };
		expect(execution.status).toBe("failed");
		expect(execution.error).toContain("slow_step");
	});

	test("does not time out step that is within its timeout", async () => {
		const executionId = randomUUID();
		const now = Math.floor(Date.now() / 1000);
		const oneMinuteAgo = now - 60;

		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
			 VALUES (?, ?, 'running', null, ?, ?)`,
		).run(executionId, "step_ok_wf", oneMinuteAgo, oneMinuteAgo);

		// Insert a step that has been running for 1 minute (within 2 min default step timeout)
		db.prepare(
			`INSERT INTO workflow_steps (execution_id, step_name, step_index, status, created_at)
			 VALUES (?, ?, ?, 'running', ?)`,
		).run(executionId, "quick_step", 0, oneMinuteAgo);

		const interval = startWorkflowTimeoutEnforcement(db, 100, {
			perWorkflow: {},
			perWorkflowStep: {},
			defaultTimeoutS: 600,
			defaultStepTimeoutS: 120,
		});

		await vi.advanceTimersByTimeAsync(200);
		clearInterval(interval);

		// Step should still be running
		const step = db
			.prepare(
				`SELECT status FROM workflow_steps WHERE execution_id = ? AND step_name = ?`,
			)
			.get(executionId, "quick_step") as { status: string };
		expect(step.status).toBe("running");
	});
});

describe("workflow step retry tracking", () => {
	let db: SqliteDatabase;
	let app: Hono;

	beforeEach(() => {
		db = openDatabase(":memory:");
		db.exec(SCHEMA);
		app = createTestApp(db);
	});

	afterEach(() => {
		db.close();
	});

	function insertExecution(id: string) {
		const now = Math.floor(Date.now() / 1000);
		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, started_at, created_at)
			 VALUES (?, ?, 'running', ?, ?)`,
		).run(id, "test_workflow", now, now);
	}

	function getStep(executionId: string, stepName: string) {
		return db
			.prepare(
				`SELECT status, output, error, attempt, max_retries, duration_ms
				 FROM workflow_steps WHERE execution_id = ? AND step_name = ?`,
			)
			.get(executionId, stepName) as {
			status: string;
			output: string | null;
			error: string | null;
			attempt: number | null;
			max_retries: number | null;
			duration_ms: number | null;
		};
	}

	function getStoredRetryAttempts(output: string | null) {
		if (!output) {
			return [];
		}

		const parsed = JSON.parse(output) as {
			retryAttempts?: Array<{
				attempt: number;
				errorMessage: string;
				durationMs?: number | null;
			}>;
		};

		return parsed.retryAttempts ?? [];
	}

	test("stepCompleteHandler stores attempt and maxRetries", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		await post(app, "/workflow/step/start", {
			executionId,
			stepName: "fetch_data",
			stepIndex: 0,
		});

		const res = await post(app, "/workflow/step/complete", {
			executionId,
			stepName: "fetch_data",
			stepIndex: 0,
			output: { records: 10 },
			durationMs: 150,
			attempt: 3,
			maxRetries: 3,
		});

		const body = (await res.json()) as { success: boolean };
		expect(body.success).toBe(true);

		const step = getStep(executionId, "fetch_data");
		expect(step.status).toBe("completed");
		expect(step.attempt).toBe(3);
		expect(step.max_retries).toBe(3);
		expect(step.output).toBe(JSON.stringify({ records: 10 }));
	});

	test("stepFailHandler stores attempt and maxRetries", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		await post(app, "/workflow/step/start", {
			executionId,
			stepName: "send_email",
			stepIndex: 0,
		});

		const res = await post(app, "/workflow/step/fail", {
			executionId,
			stepName: "send_email",
			stepIndex: 0,
			error: "SMTP connection refused",
			durationMs: 5000,
			attempt: 4,
			maxRetries: 3,
		});

		const body = (await res.json()) as { success: boolean };
		expect(body.success).toBe(true);

		const step = getStep(executionId, "send_email");
		expect(step.status).toBe("failed");
		expect(step.attempt).toBe(4);
		expect(step.max_retries).toBe(3);
		expect(step.error).toBe("SMTP connection refused");
	});

	test("stepRetryHandler preserves failed retry errors for later inspection", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		await post(app, "/workflow/step/start", {
			executionId,
			stepName: "send_email",
			stepIndex: 0,
			input: { email: "hello@example.com" },
		});

		await post(app, "/workflow/step/retry", {
			executionId,
			stepName: "send_email",
			stepIndex: 0,
			input: { email: "hello@example.com" },
			error: "SMTP connection refused",
			durationMs: 25,
			attempt: 1,
			maxRetries: 3,
		});

		await post(app, "/workflow/step/complete", {
			executionId,
			stepName: "send_email",
			stepIndex: 0,
			input: { email: "hello@example.com" },
			output: { delivered: true },
			durationMs: 80,
			attempt: 2,
			maxRetries: 3,
		});

		const step = getStep(executionId, "send_email");
		expect(step.status).toBe("completed");
		expect(step.error).toBeNull();
		expect(step.attempt).toBe(2);
		expect(getStoredRetryAttempts(step.output)).toEqual([
			{
				attempt: 1,
				errorMessage: "SMTP connection refused",
				durationMs: 25,
			},
		]);
	});

	test("stepCompleteHandler stores null attempt/maxRetries when not provided", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		await post(app, "/workflow/step/start", {
			executionId,
			stepName: "legacy_step",
			stepIndex: 0,
		});

		await post(app, "/workflow/step/complete", {
			executionId,
			stepName: "legacy_step",
			stepIndex: 0,
			output: { ok: true },
			durationMs: 50,
			// no attempt or maxRetries
		});

		const step = getStep(executionId, "legacy_step");
		expect(step.status).toBe("completed");
		expect(step.attempt).toBeNull();
		expect(step.max_retries).toBeNull();
	});

	test("stepFailHandler stores null attempt/maxRetries when not provided", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		await post(app, "/workflow/step/start", {
			executionId,
			stepName: "legacy_fail",
			stepIndex: 0,
		});

		await post(app, "/workflow/step/fail", {
			executionId,
			stepName: "legacy_fail",
			stepIndex: 0,
			error: "Old error",
			durationMs: 50,
			// no attempt or maxRetries
		});

		const step = getStep(executionId, "legacy_fail");
		expect(step.status).toBe("failed");
		expect(step.attempt).toBeNull();
		expect(step.max_retries).toBeNull();
	});

	test("attempt=1 maxRetries=0 means no-retry step that failed immediately", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		await post(app, "/workflow/step/start", {
			executionId,
			stepName: "no_retry",
			stepIndex: 0,
		});

		await post(app, "/workflow/step/fail", {
			executionId,
			stepName: "no_retry",
			stepIndex: 0,
			error: "Immediate failure",
			durationMs: 10,
			attempt: 1,
			maxRetries: 0,
		});

		const step = getStep(executionId, "no_retry");
		expect(step.status).toBe("failed");
		expect(step.attempt).toBe(1);
		expect(step.max_retries).toBe(0);
	});

	test("attempt=1 maxRetries=3 means succeeded on first try with 3 retries available", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		await post(app, "/workflow/step/start", {
			executionId,
			stepName: "first_try_success",
			stepIndex: 0,
		});

		await post(app, "/workflow/step/complete", {
			executionId,
			stepName: "first_try_success",
			stepIndex: 0,
			output: { data: "result" },
			durationMs: 75,
			attempt: 1,
			maxRetries: 3,
		});

		const step = getStep(executionId, "first_try_success");
		expect(step.status).toBe("completed");
		expect(step.attempt).toBe(1);
		expect(step.max_retries).toBe(3);
	});
});

describe("suspendable workflow dispatch", () => {
	const workerUrl = "http://localhost:9999";
	let db: SqliteDatabase;

	beforeEach(() => {
		db = openDatabase(":memory:");
		db.exec(SCHEMA);
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		db.close();
	});

	function insertRunning(startedAt = Math.floor(Date.now() / 1000)) {
		const id = randomUUID();
		db.prepare(
			`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
			 VALUES (?, 'wf', 'running', ?, ?, ?)`,
		).run(id, JSON.stringify({ n: 1 }), startedAt, startedAt);
		return id;
	}

	function getExecution(id: string) {
		return db
			.prepare(
				`SELECT status, error, started_at, dispatched_at, resume_at FROM workflow_executions WHERE id = ?`,
			)
			.get(id) as {
			status: string;
			error: string | null;
			started_at: number;
			dispatched_at: number | null;
			resume_at: number | null;
		};
	}

	function stubWorker(...results: Array<Record<string, unknown>>) {
		const fetchSpy = vi.fn((_url: string, _init: RequestInit) => {
			const result = results.shift() ?? { success: true };
			return Promise.resolve(
				Response.json(result, { status: result.success === false ? 500 : 200 }),
			);
		});
		vi.stubGlobal("fetch", fetchSpy);
		return fetchSpy;
	}

	test("dispatches the next step right away after a suspension", async () => {
		const fetchSpy = stubWorker(
			{ success: true, suspended: true, resumeAt: null },
			{ success: true, suspended: true, resumeAt: null },
			{ success: true },
		);
		const id = insertRunning();

		await createWorkflowDispatcher(db, workerUrl).dispatch(id);

		expect(fetchSpy).toHaveBeenCalledTimes(3);
		const headers = fetchSpy.mock.calls[0]?.[1].headers as Record<
			string,
			string
		>;
		expect(headers["X-Ploy-Workflow-Suspendable"]).toBe("true");
		expect(headers["X-Ploy-Execution-Id"]).toBe(id);
		expect(fetchSpy.mock.calls[0]?.[1].body).toBe(JSON.stringify({ n: 1 }));
		expect(getExecution(id).dispatched_at).not.toBeNull();
	});

	test("a runtime that does not suspend runs the workflow in one invocation", async () => {
		const fetchSpy = stubWorker({ success: true });
		const id = insertRunning();

		await createWorkflowDispatcher(db, workerUrl).dispatch(id);

		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(getExecution(id).resume_at).toBeNull();
	});

	test("a sleep holds no invocation and resumes once it ends", async () => {
		const resumeAt = Date.now() + 60_000;
		const fetchSpy = stubWorker(
			{ success: true, suspended: true, resumeAt },
			{ success: true },
		);
		const startedAt = Math.floor(Date.now() / 1000) - 10;
		const id = insertRunning(startedAt);
		const dispatcher = createWorkflowDispatcher(db, workerUrl);

		await dispatcher.dispatch(id);

		const sleeping = getExecution(id);
		expect(sleeping.status).toBe("running");
		expect(sleeping.resume_at).toBe(resumeAt);
		expect(sleeping.dispatched_at).toBeNull();
		// Sleeping does not count toward the workflow's timeout.
		expect(sleeping.started_at).toBe(startedAt + 60);

		const interval = startWorkflowResumePolling(db, dispatcher, 1000);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(31_000);
		clearInterval(interval);

		expect(fetchSpy).toHaveBeenCalledTimes(2);
		expect(getExecution(id).resume_at).toBeNull();
	});

	test("stalled recovery leaves sleeping executions to the resume poller", async () => {
		const fetchSpy = stubWorker();
		const longAgo = Math.floor(Date.now() / 1000) - 200 * 60;
		const id = insertRunning(longAgo);
		db.prepare(`UPDATE workflow_executions SET resume_at = ? WHERE id = ?`).run(
			Date.now() + 60_000,
			id,
		);

		const interval = startStalledWorkflowRecovery(
			db,
			createWorkflowDispatcher(db, workerUrl),
			100,
		);
		await vi.advanceTimersByTimeAsync(200);
		clearInterval(interval);

		expect(fetchSpy).not.toHaveBeenCalled();
	});

	test("stops dispatching a cancelled execution", async () => {
		const id = insertRunning();
		const fetchSpy = vi.fn(() => {
			db.prepare(
				`UPDATE workflow_executions SET status = 'cancelled' WHERE id = ?`,
			).run(id);
			return Promise.resolve(
				Response.json({ success: true, suspended: true, resumeAt: null }),
			);
		});
		vi.stubGlobal("fetch", fetchSpy);

		await createWorkflowDispatcher(db, workerUrl).dispatch(id);

		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(getExecution(id).status).toBe("cancelled");
	});

	test("marks the execution failed when the worker fails before the runtime", async () => {
		stubWorker({ success: false, error: "Invalid workflow definition" });
		const id = insertRunning();

		await createWorkflowDispatcher(db, workerUrl).dispatch(id);

		expect(getExecution(id)).toMatchObject({
			status: "failed",
			error: "Invalid workflow definition",
		});
	});

	test("trigger dispatches to a loopback dispatch URL only", async () => {
		const fetchSpy = stubWorker();
		const handlers = createWorkflowHandlers(db, createWorkflowDispatcher(db));
		const app = new Hono();
		app.post("/workflow/trigger", handlers.triggerHandler);

		const local = await post(app, "/workflow/trigger", {
			workflowName: "wf",
			input: {},
			dispatchUrl: "http://localhost:3000/ploy-handler",
		});
		expect(await local.json()).toMatchObject({ dispatched: true });
		const remote = await post(app, "/workflow/trigger", {
			workflowName: "wf",
			input: {},
			dispatchUrl: "http://example.com/ploy-handler",
		});
		expect(await remote.json()).toMatchObject({ dispatched: false });
		await vi.advanceTimersByTimeAsync(0);

		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(fetchSpy.mock.calls[0]?.[0]).toBe(
			"http://localhost:3000/ploy-handler",
		);
	});
});
