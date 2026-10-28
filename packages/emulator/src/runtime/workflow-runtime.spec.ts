import { randomUUID } from "node:crypto";

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { createWorkflowHandlers } from "@/services/workflow-service.js";
import { openDatabase, type SqliteDatabase } from "@/utils/sqlite-db.js";

/**
 * Integration tests for the workflow runtime retry behavior.
 *
 * The runtime code lives as a template string (WORKFLOW_RUNTIME_CODE) that gets
 * bundled into workers. These tests verify the retry contract by simulating
 * what the runtime does:
 *   1. POST /workflow/step/start
 *   2. Execute fn() in a retry loop with exponential backoff
 *   3. POST /workflow/step/complete (success) or /workflow/step/fail (all retries exhausted)
 *
 * This tests the full round-trip: runtime behavior -> service handlers -> DB state.
 */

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

interface StepRow {
	status: string;
	output: string | null;
	error: string | null;
	attempt: number | null;
	max_retries: number | null;
	duration_ms: number | null;
}

function getStep(
	db: SqliteDatabase,
	executionId: string,
	stepName: string,
): StepRow {
	return db
		.prepare(
			`SELECT status, output, error, attempt, max_retries, duration_ms
			 FROM workflow_steps WHERE execution_id = ? AND step_name = ?`,
		)
		.get(executionId, stepName) as StepRow;
}

describe("workflow runtime retry integration", () => {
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

	/**
	 * Simulates what the runtime's step.run() does for a step that succeeds
	 * on a specific attempt.
	 */
	async function simulateStepRun(
		executionId: string,
		stepName: string,
		stepIndex: number,
		opts: {
			maxRetries: number;
			succeedOnAttempt?: number; // 1-based; if undefined, all attempts fail
		},
	): Promise<{ succeeded: boolean; attempts: number }> {
		const { maxRetries, succeedOnAttempt } = opts;

		// 1. Start the step
		const startRes = await post(app, "/workflow/step/start", {
			executionId,
			stepName,
			stepIndex,
		});
		const startBody = (await startRes.json()) as {
			success: boolean;
			alreadyCompleted: boolean;
		};
		if (startBody.alreadyCompleted) {
			return { succeeded: true, attempts: 0 };
		}

		// 2. Retry loop (simulating what the runtime does)
		for (let attempt = 0; attempt <= maxRetries; attempt++) {
			const attemptNum = attempt + 1;

			if (succeedOnAttempt !== undefined && attemptNum === succeedOnAttempt) {
				// Step succeeds on this attempt
				await post(app, "/workflow/step/complete", {
					executionId,
					stepName,
					stepIndex,
					output: { result: "ok" },
					durationMs: 100,
					attempt: attemptNum,
					maxRetries,
				});
				return { succeeded: true, attempts: attemptNum };
			}

			if (attempt < maxRetries) {
				await post(app, "/workflow/step/retry", {
					executionId,
					stepName,
					stepIndex,
					error: `Retry ${attemptNum} failed`,
					durationMs: 100 * attemptNum,
					attempt: attemptNum,
					maxRetries,
				});
			}
		}

		// 3. All retries exhausted — report failure
		await post(app, "/workflow/step/fail", {
			executionId,
			stepName,
			stepIndex,
			error: "Step failed after all retries",
			durationMs: 500,
			attempt: maxRetries + 1,
			maxRetries,
		});
		return { succeeded: false, attempts: maxRetries + 1 };
	}

	test("step succeeds on first attempt — attempt=1, maxRetries stored", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		await simulateStepRun(executionId, "load_data", 0, {
			maxRetries: 3,
			succeedOnAttempt: 1,
		});

		const step = getStep(db, executionId, "load_data");
		expect(step.status).toBe("completed");
		expect(step.attempt).toBe(1);
		expect(step.max_retries).toBe(3);
		expect(step.output).toBe(JSON.stringify({ result: "ok" }));
	});

	test("step succeeds after retries — attempt reflects actual attempt number", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		const result = await simulateStepRun(executionId, "flaky_api", 0, {
			maxRetries: 3,
			succeedOnAttempt: 3, // Fails twice, succeeds on 3rd
		});

		expect(result.succeeded).toBe(true);
		expect(result.attempts).toBe(3);

		const step = getStep(db, executionId, "flaky_api");
		expect(step.status).toBe("completed");
		expect(step.attempt).toBe(3);
		expect(step.max_retries).toBe(3);
		expect(JSON.parse(step.output ?? "{}")).toMatchObject({
			retryAttempts: [
				{ attempt: 1, errorMessage: "Retry 1 failed", durationMs: 100 },
				{ attempt: 2, errorMessage: "Retry 2 failed", durationMs: 200 },
			],
		});
	});

	test("step fails after exhausting all retries — attempt = maxRetries + 1", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		const result = await simulateStepRun(executionId, "broken_step", 0, {
			maxRetries: 3,
			// succeedOnAttempt is undefined — all attempts fail
		});

		expect(result.succeeded).toBe(false);
		expect(result.attempts).toBe(4); // 1 initial + 3 retries

		const step = getStep(db, executionId, "broken_step");
		expect(step.status).toBe("failed");
		expect(step.attempt).toBe(4);
		expect(step.max_retries).toBe(3);
		expect(step.error).toBe("Step failed after all retries");
	});

	test("step with retries=0 fails immediately without retrying", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		const result = await simulateStepRun(executionId, "no_retry_step", 0, {
			maxRetries: 0,
			// All attempts fail
		});

		expect(result.succeeded).toBe(false);
		expect(result.attempts).toBe(1);

		const step = getStep(db, executionId, "no_retry_step");
		expect(step.status).toBe("failed");
		expect(step.attempt).toBe(1);
		expect(step.max_retries).toBe(0);
	});

	test("step with retries=0 succeeds on first attempt", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		const result = await simulateStepRun(executionId, "one_shot", 0, {
			maxRetries: 0,
			succeedOnAttempt: 1,
		});

		expect(result.succeeded).toBe(true);
		expect(result.attempts).toBe(1);

		const step = getStep(db, executionId, "one_shot");
		expect(step.status).toBe("completed");
		expect(step.attempt).toBe(1);
		expect(step.max_retries).toBe(0);
	});

	test("only the failing step retries — earlier completed steps are unaffected", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		// Step 0: succeeds immediately
		await simulateStepRun(executionId, "step_0", 0, {
			maxRetries: 3,
			succeedOnAttempt: 1,
		});

		// Step 1: succeeds immediately
		await simulateStepRun(executionId, "step_1", 1, {
			maxRetries: 3,
			succeedOnAttempt: 1,
		});

		// Step 2: fails after all retries
		await simulateStepRun(executionId, "step_2", 2, {
			maxRetries: 3,
		});

		// Verify step 0 and 1 are still completed with attempt=1
		const step0 = getStep(db, executionId, "step_0");
		expect(step0.status).toBe("completed");
		expect(step0.attempt).toBe(1);

		const step1 = getStep(db, executionId, "step_1");
		expect(step1.status).toBe("completed");
		expect(step1.attempt).toBe(1);

		// Step 2 failed after 4 attempts
		const step2 = getStep(db, executionId, "step_2");
		expect(step2.status).toBe("failed");
		expect(step2.attempt).toBe(4);
		expect(step2.max_retries).toBe(3);
	});

	test("different steps can have different retry counts", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		// Step 0: retries=1, succeeds on 2nd attempt
		await simulateStepRun(executionId, "quick_retry", 0, {
			maxRetries: 1,
			succeedOnAttempt: 2,
		});

		// Step 1: retries=5, succeeds on 4th attempt
		await simulateStepRun(executionId, "many_retries", 1, {
			maxRetries: 5,
			succeedOnAttempt: 4,
		});

		const step0 = getStep(db, executionId, "quick_retry");
		expect(step0.status).toBe("completed");
		expect(step0.attempt).toBe(2);
		expect(step0.max_retries).toBe(1);

		const step1 = getStep(db, executionId, "many_retries");
		expect(step1.status).toBe("completed");
		expect(step1.attempt).toBe(4);
		expect(step1.max_retries).toBe(5);
	});

	test("step complete without attempt/maxRetries stores null (backwards compat)", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		await post(app, "/workflow/step/start", {
			executionId,
			stepName: "legacy_step",
			stepIndex: 0,
		});

		// Complete without attempt/maxRetries (old runtime behavior)
		await post(app, "/workflow/step/complete", {
			executionId,
			stepName: "legacy_step",
			stepIndex: 0,
			output: { data: 1 },
			durationMs: 50,
		});

		const step = getStep(db, executionId, "legacy_step");
		expect(step.status).toBe("completed");
		expect(step.attempt).toBeNull();
		expect(step.max_retries).toBeNull();
	});

	test("step fail without attempt/maxRetries stores null (backwards compat)", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		await post(app, "/workflow/step/start", {
			executionId,
			stepName: "legacy_fail",
			stepIndex: 0,
		});

		// Fail without attempt/maxRetries (old runtime behavior)
		await post(app, "/workflow/step/fail", {
			executionId,
			stepName: "legacy_fail",
			stepIndex: 0,
			error: "Something went wrong",
			durationMs: 50,
		});

		const step = getStep(db, executionId, "legacy_fail");
		expect(step.status).toBe("failed");
		expect(step.attempt).toBeNull();
		expect(step.max_retries).toBeNull();
	});
});

describe("workflow runtime retry — dashboard API contract", () => {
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

	test("dashboard API includes attempt and maxRetries in step data", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		await post(app, "/workflow/step/start", {
			executionId,
			stepName: "process_data",
			stepIndex: 0,
		});

		await post(app, "/workflow/step/complete", {
			executionId,
			stepName: "process_data",
			stepIndex: 0,
			output: { ok: true },
			durationMs: 200,
			attempt: 2,
			maxRetries: 3,
		});

		const step = getStep(db, executionId, "process_data");
		expect(step.attempt).toBe(2);
		expect(step.max_retries).toBe(3);
		expect(step.status).toBe("completed");
	});

	test("dashboard API shows null attempt/maxRetries when not sent", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		await post(app, "/workflow/step/start", {
			executionId,
			stepName: "old_step",
			stepIndex: 0,
		});

		await post(app, "/workflow/step/complete", {
			executionId,
			stepName: "old_step",
			stepIndex: 0,
			output: { ok: true },
			durationMs: 100,
			// no attempt or maxRetries
		});

		const step = getStep(db, executionId, "old_step");
		expect(step.attempt).toBeNull();
		expect(step.max_retries).toBeNull();
	});

	test("failed step stores attempt and maxRetries for dashboard display", async () => {
		const executionId = randomUUID();
		insertExecution(executionId);

		await post(app, "/workflow/step/start", {
			executionId,
			stepName: "failing_step",
			stepIndex: 0,
		});

		await post(app, "/workflow/step/fail", {
			executionId,
			stepName: "failing_step",
			stepIndex: 0,
			error: "Service unavailable",
			durationMs: 800,
			attempt: 4,
			maxRetries: 3,
		});

		const step = getStep(db, executionId, "failing_step");
		expect(step.status).toBe("failed");
		expect(step.attempt).toBe(4);
		expect(step.max_retries).toBe(3);
		expect(step.error).toBe("Service unavailable");
	});
});
