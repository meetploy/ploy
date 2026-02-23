import { randomUUID } from "node:crypto";

import type { SqliteDatabase } from "@/utils/sqlite-db.js";
import type { Context } from "hono";

export interface WorkflowExecution {
	id: string;
	workflowName: string;
	status: "pending" | "running" | "completed" | "failed" | "cancelled";
	input: unknown;
	output: unknown;
	error: string | null;
	startedAt: number | null;
	completedAt: number | null;
	createdAt: number;
}

export interface WorkflowStep {
	id: number;
	executionId: string;
	stepName: string;
	stepIndex: number;
	status: "pending" | "running" | "completed" | "failed";
	output: unknown;
	error: string | null;
	durationMs: number | null;
	createdAt: number;
}

export function createWorkflowHandlers(db: SqliteDatabase, workerUrl?: string) {
	const triggerHandler = async (c: Context) => {
		try {
			const body: {
				workflowName: string;
				input: unknown;
			} = await c.req.json();
			const { workflowName, input } = body;

			const id = randomUUID();
			const now = Math.floor(Date.now() / 1000);

			db.prepare(
				`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
				 VALUES (?, ?, 'running', ?, ?, ?)`,
			).run(id, workflowName, JSON.stringify(input), now, now);

			// Fire off the workflow execution to the worker (fire and forget)
			if (workerUrl) {
				fetch(workerUrl, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Ploy-Workflow-Execution": "true",
						"X-Ploy-Workflow-Name": workflowName,
						"X-Ploy-Execution-Id": id,
					},
					body: JSON.stringify(input),
				}).catch(() => {
					// Ignore errors - the workflow will be marked as failed via the fail endpoint
				});
			}

			return c.json({ success: true, executionId: id });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, error: message }, 500);
		}
	};

	const statusHandler = async (c: Context) => {
		try {
			const body: { executionId: string } = await c.req.json();
			const { executionId } = body;

			const execution = db
				.prepare(
					`SELECT id, workflow_name, status, input, output, error, started_at, completed_at, created_at
					 FROM workflow_executions WHERE id = ?`,
				)
				.get(executionId) as
				| {
						id: string;
						workflow_name: string;
						status: string;
						input: string | null;
						output: string | null;
						error: string | null;
						started_at: number | null;
						completed_at: number | null;
						created_at: number;
				  }
				| undefined;

			if (!execution) {
				return c.json({ success: false, error: "Execution not found" }, 404);
			}

			const steps = db
				.prepare(
					`SELECT step_name, step_index, status, output, error, duration_ms
					 FROM workflow_steps WHERE execution_id = ? ORDER BY step_index`,
				)
				.all(executionId) as Array<{
				step_name: string;
				step_index: number;
				status: string;
				output: string | null;
				error: string | null;
				duration_ms: number | null;
			}>;

			return c.json({
				success: true,
				execution: {
					id: execution.id,
					workflowName: execution.workflow_name,
					status: execution.status,
					input: execution.input
						? (JSON.parse(execution.input) as unknown)
						: null,
					output: execution.output
						? (JSON.parse(execution.output) as unknown)
						: null,
					error: execution.error,
					startedAt: execution.started_at
						? new Date(execution.started_at * 1000).toISOString()
						: null,
					completedAt: execution.completed_at
						? new Date(execution.completed_at * 1000).toISOString()
						: null,
					steps: steps.map((s) => ({
						stepName: s.step_name,
						stepIndex: s.step_index,
						status: s.status,
						output: s.output ? (JSON.parse(s.output) as unknown) : null,
						error: s.error,
						durationMs: s.duration_ms,
					})),
				},
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, error: message }, 500);
		}
	};

	const cancelHandler = async (c: Context) => {
		try {
			const body: { executionId: string } = await c.req.json();
			const { executionId } = body;

			const now = Math.floor(Date.now() / 1000);
			const result = db
				.prepare(
					`UPDATE workflow_executions
					 SET status = 'cancelled', completed_at = ?
					 WHERE id = ? AND status IN ('pending', 'running')`,
				)
				.run(now, executionId);

			if (result.changes === 0) {
				return c.json(
					{ success: false, error: "Execution not found or already completed" },
					404,
				);
			}

			return c.json({ success: true });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, error: message }, 500);
		}
	};

	const stepStartHandler = async (c: Context) => {
		try {
			const body: {
				executionId: string;
				stepName: string;
				stepIndex: number;
			} = await c.req.json();
			const { executionId, stepName, stepIndex } = body;

			const existing = db
				.prepare(
					`SELECT status, output FROM workflow_steps
					 WHERE execution_id = ? AND step_name = ? AND step_index = ?`,
				)
				.get(executionId, stepName, stepIndex) as
				| {
						status: string;
						output: string | null;
				  }
				| undefined;

			if (existing && existing.status === "completed") {
				// Step already completed — return cached result (idempotency)
				return c.json({
					success: true,
					alreadyCompleted: true,
					output: existing.output
						? (JSON.parse(existing.output) as unknown)
						: null,
				});
			}

			const now = Math.floor(Date.now() / 1000);

			if (existing) {
				// Step exists but was not completed (e.g. worker crashed mid-step).
				// Reset it to running so the handler re-executes it.
				db.prepare(
					`UPDATE workflow_steps SET status = 'running', error = NULL WHERE execution_id = ? AND step_name = ? AND step_index = ?`,
				).run(executionId, stepName, stepIndex);
			} else {
				db.prepare(
					`INSERT INTO workflow_steps (execution_id, step_name, step_index, status, created_at)
					 VALUES (?, ?, ?, 'running', ?)`,
				).run(executionId, stepName, stepIndex, now);
			}

			return c.json({ success: true, alreadyCompleted: false });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, error: message }, 500);
		}
	};

	const stepCompleteHandler = async (c: Context) => {
		try {
			const body: {
				executionId: string;
				stepName: string;
				stepIndex?: number;
				output: unknown;
				durationMs: number;
			} = await c.req.json();
			const { executionId, stepName, stepIndex, output, durationMs } = body;

			if (stepIndex !== undefined) {
				db.prepare(
					`UPDATE workflow_steps
					 SET status = 'completed', output = ?, duration_ms = ?
					 WHERE execution_id = ? AND step_name = ? AND step_index = ?`,
				).run(
					JSON.stringify(output),
					durationMs,
					executionId,
					stepName,
					stepIndex,
				);
			} else {
				db.prepare(
					`UPDATE workflow_steps
					 SET status = 'completed', output = ?, duration_ms = ?
					 WHERE execution_id = ? AND step_name = ?`,
				).run(JSON.stringify(output), durationMs, executionId, stepName);
			}

			return c.json({ success: true });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, error: message }, 500);
		}
	};

	const stepFailHandler = async (c: Context) => {
		try {
			const body: {
				executionId: string;
				stepName: string;
				stepIndex?: number;
				error: string;
				durationMs: number;
			} = await c.req.json();
			const { executionId, stepName, stepIndex, error, durationMs } = body;

			if (stepIndex !== undefined) {
				db.prepare(
					`UPDATE workflow_steps
					 SET status = 'failed', error = ?, duration_ms = ?
					 WHERE execution_id = ? AND step_name = ? AND step_index = ?`,
				).run(error, durationMs, executionId, stepName, stepIndex);
			} else {
				db.prepare(
					`UPDATE workflow_steps
					 SET status = 'failed', error = ?, duration_ms = ?
					 WHERE execution_id = ? AND step_name = ?`,
				).run(error, durationMs, executionId, stepName);
			}

			return c.json({ success: true });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, error: message }, 500);
		}
	};

	const completeHandler = async (c: Context) => {
		try {
			const body: {
				executionId: string;
				output: unknown;
			} = await c.req.json();
			const { executionId, output } = body;

			const now = Math.floor(Date.now() / 1000);
			db.prepare(
				`UPDATE workflow_executions
				 SET status = 'completed', output = ?, completed_at = ?
				 WHERE id = ?`,
			).run(JSON.stringify(output), now, executionId);

			return c.json({ success: true });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, error: message }, 500);
		}
	};

	const failHandler = async (c: Context) => {
		try {
			const body: {
				executionId: string;
				error: string;
			} = await c.req.json();
			const { executionId, error } = body;

			const now = Math.floor(Date.now() / 1000);
			db.prepare(
				`UPDATE workflow_executions
				 SET status = 'failed', error = ?, completed_at = ?
				 WHERE id = ?`,
			).run(error, now, executionId);

			return c.json({ success: true });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, error: message }, 500);
		}
	};

	return {
		triggerHandler,
		statusHandler,
		cancelHandler,
		stepStartHandler,
		stepCompleteHandler,
		stepFailHandler,
		completeHandler,
		failHandler,
	};
}

export const DEFAULT_WORKFLOW_STALL_TIMEOUT_S = 30 * 60; // 30 minutes in seconds

export interface WorkflowStallTimeouts {
	/** Per-workflow stall timeouts in seconds, keyed by workflow resource name. */
	perWorkflow: Record<string, number>;
	/** Default timeout used when no per-workflow timeout is configured. */
	defaultTimeoutS: number;
}

function getStallTimeoutForWorkflow(
	workflowName: string,
	timeouts: WorkflowStallTimeouts,
): number {
	return timeouts.perWorkflow[workflowName] ?? timeouts.defaultTimeoutS;
}

export function startStalledWorkflowRecovery(
	db: Database.Database,
	workerUrl: string,
	intervalMs = 5000,
	timeouts: WorkflowStallTimeouts = {
		perWorkflow: {},
		defaultTimeoutS: DEFAULT_WORKFLOW_STALL_TIMEOUT_S,
	},
): NodeJS.Timeout {
	return setInterval(
		() =>
			void (async () => {
				try {
					// Use the minimum configured timeout as the query threshold
					// to catch all potentially stalled executions
					const allTimeouts = [
						timeouts.defaultTimeoutS,
						...Object.values(timeouts.perWorkflow),
					];
					const minTimeoutS = Math.min(...allTimeouts);
					const queryThreshold = Math.floor(Date.now() / 1000) - minTimeoutS;

					const stalledCandidates = db
						.prepare(
							`SELECT id, workflow_name, input, started_at FROM workflow_executions
					 WHERE status = 'running' AND started_at < ?`,
						)
						.all(queryThreshold) as Array<{
						id: string;
						workflow_name: string;
						input: string | null;
						started_at: number;
					}>;

					const now = Math.floor(Date.now() / 1000);

					for (const execution of stalledCandidates) {
						// Check per-workflow timeout
						const timeoutS = getStallTimeoutForWorkflow(
							execution.workflow_name,
							timeouts,
						);
						const threshold = now - timeoutS;
						if (execution.started_at >= threshold) {
							// Not actually stalled for this workflow's timeout
							continue;
						}

						// Parse input before resetting steps to avoid leaving
						// the execution in an unrecoverable state on malformed payload
						let input: unknown = null;
						if (execution.input) {
							try {
								input = JSON.parse(execution.input);
							} catch {
								// Mark execution as failed to prevent infinite recovery loop
								db.prepare(
									`UPDATE workflow_executions SET status = 'failed', error = 'Malformed workflow input payload', completed_at = ? WHERE id = ?`,
								).run(now, execution.id);
								continue;
							}
						}

						// Reset any RUNNING steps back to pending so they can re-execute
						db.prepare(
							`UPDATE workflow_steps SET status = 'pending', error = NULL
					 WHERE execution_id = ? AND status = 'running'`,
						).run(execution.id);

						try {
							const response = await fetch(workerUrl, {
								method: "POST",
								headers: {
									"Content-Type": "application/json",
									"X-Ploy-Workflow-Execution": "true",
									"X-Ploy-Workflow-Name": execution.workflow_name,
									"X-Ploy-Execution-Id": execution.id,
								},
								body: JSON.stringify(input),
							});

							if (response.ok) {
								// Only update started_at after successful dispatch
								db.prepare(
									`UPDATE workflow_executions SET started_at = ? WHERE id = ?`,
								).run(Math.floor(Date.now() / 1000), execution.id);
							}
						} catch {
							// Dispatch failed - leave started_at unchanged so recovery retries sooner
						}
					}
				} catch {
					// Ignore errors in recovery polling
				}
			})(),
		intervalMs,
	);
}

export interface WorkflowExecutor {
	triggerWorkflow: (
		workflowName: string,
		input: unknown,
		workerUrl: string,
	) => Promise<string>;
}

export function createWorkflowExecutor(db: SqliteDatabase): WorkflowExecutor {
	return {
		triggerWorkflow(
			workflowName: string,
			input: unknown,
			workerUrl: string,
		): Promise<string> {
			const id = randomUUID();
			const now = Math.floor(Date.now() / 1000);

			db.prepare(
				`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at)
				 VALUES (?, ?, 'running', ?, ?, ?)`,
			).run(id, workflowName, JSON.stringify(input), now, now);

			fetch(workerUrl, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Ploy-Workflow-Execution": "true",
					"X-Ploy-Workflow-Name": workflowName,
					"X-Ploy-Execution-Id": id,
				},
				body: JSON.stringify(input),
			}).catch(() => {});

			return Promise.resolve(id);
		},
	};
}
