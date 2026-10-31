import { randomUUID } from "node:crypto";

import * as logger from "@/utils/logger.js";

import {
	WORKFLOW_SUSPENDABLE_HEADER,
	WORKFLOW_ACKNOWLEDGEMENT_PENDING,
} from "@meetploy/shared";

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
	attempt: number | null;
	maxRetries: number | null;
	createdAt: number;
}

interface StoredStepIoPayload {
	__ployStepIo: true;
	input?: unknown;
	output?: unknown;
	retryAttempts?: StoredStepRetryAttempt[];
}

interface StoredStepRetryAttempt {
	attempt: number;
	errorMessage: string;
	durationMs: number | null;
}

function buildStoredStepIoPayload({
	input,
	output,
	retryAttempts,
}: {
	input: unknown;
	output?: unknown;
	retryAttempts?: StoredStepRetryAttempt[];
}): StoredStepIoPayload | unknown {
	if (
		input === undefined &&
		(retryAttempts === undefined || retryAttempts.length === 0)
	) {
		return output;
	}

	return {
		__ployStepIo: true,
		input,
		output,
		retryAttempts,
	};
}

function serializeStepPayload(
	value: StoredStepIoPayload | unknown,
): string | null {
	if (value === undefined) {
		return null;
	}

	return JSON.stringify(value);
}

function isStoredStepIoPayload(value: unknown): value is StoredStepIoPayload {
	return (
		typeof value === "object" &&
		value !== null &&
		"__ployStepIo" in value &&
		(value as { __ployStepIo?: unknown }).__ployStepIo === true
	);
}

function extractStepInput(value: unknown): unknown {
	if (!isStoredStepIoPayload(value)) {
		return null;
	}

	return value.input ?? null;
}

function extractStepOutput(value: unknown): unknown {
	if (!isStoredStepIoPayload(value)) {
		return value ?? null;
	}

	return value.output ?? null;
}

function extractStepRetryAttempts(value: unknown): StoredStepRetryAttempt[] {
	if (!isStoredStepIoPayload(value) || !Array.isArray(value.retryAttempts)) {
		return [];
	}

	const retryAttempts: StoredStepRetryAttempt[] = [];

	for (const entry of value.retryAttempts) {
		if (
			typeof entry !== "object" ||
			entry === null ||
			typeof entry.attempt !== "number" ||
			typeof entry.errorMessage !== "string"
		) {
			continue;
		}

		retryAttempts.push({
			attempt: entry.attempt,
			errorMessage: entry.errorMessage,
			durationMs:
				typeof entry.durationMs === "number" ? entry.durationMs : null,
		});
	}

	return retryAttempts;
}

/** Invocations run back to back before an execution waits for the poller. */
const MAX_CONSECUTIVE_INVOCATIONS = 50;

interface WorkflowDispatchResult {
	success?: boolean;
	acknowledgementPending?: boolean;
	error?: string;
	// Set by a runtime that stopped after a step; runtimes that predate
	// suspension run to completion and never set it.
	suspended?: boolean;
	resumeAt?: number | null;
}

export interface WorkflowDispatcher {
	/** Whether executions without their own dispatch URL have a target. */
	hasDefaultTarget: boolean;
	/**
	 * Runs the execution's invocations one step at a time until it finishes,
	 * fails, or sleeps on step.sleep().
	 */
	dispatch: (executionId: string) => Promise<void>;
	/** Whether an invocation of the execution is in flight. */
	isActive: (executionId: string) => boolean;
}

function isLoopbackUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return (
			(url.protocol === "http:" || url.protocol === "https:") &&
			["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
		);
	} catch {
		return false;
	}
}

/**
 * Dispatches workflow executions like the production broker: each invocation
 * may stop after one step, and the next one starts right away, or once a
 * sleep ends. Executions go to `workerUrl`, or to the dispatch URL their
 * trigger registered (the Next.js dev handler).
 */
export function createWorkflowDispatcher(
	db: SqliteDatabase,
	workerUrl?: string,
): WorkflowDispatcher {
	const active = new Set<string>();

	const markFailed = (executionId: string, error: string) => {
		db.prepare(
			`UPDATE workflow_executions
			 SET status = 'failed', error = ?, completed_at = ?
			 WHERE id = ? AND status = 'running'`,
		).run(error, Math.floor(Date.now() / 1000), executionId);
	};

	/** Returns true when the next step should run right away. */
	const runInvocation = async (executionId: string): Promise<boolean> => {
		const execution = db
			.prepare(
				`SELECT workflow_name, status, input, dispatch_url, error FROM workflow_executions WHERE id = ?`,
			)
			.get(executionId) as
			| {
					workflow_name: string;
					status: string;
					input: string | null;
					dispatch_url: string | null;
					error: string | null;
			  }
			| undefined;
		const target = workerUrl ?? execution?.dispatch_url;
		if (
			execution?.status !== "running" ||
			!target ||
			execution.error === WORKFLOW_ACKNOWLEDGEMENT_PENDING
		) {
			return false;
		}

		let input: unknown = null;
		if (execution.input) {
			try {
				input = JSON.parse(execution.input);
			} catch {
				markFailed(executionId, "Malformed workflow input payload");
				return false;
			}
		}

		db.prepare(
			`UPDATE workflow_executions SET dispatched_at = ?, resume_at = NULL WHERE id = ?`,
		).run(Math.floor(Date.now() / 1000), executionId);

		let response: Response;
		try {
			response = await fetch(target, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Ploy-Workflow-Execution": "true",
					"X-Ploy-Workflow-Name": execution.workflow_name,
					"X-Ploy-Execution-Id": executionId,
					[WORKFLOW_SUSPENDABLE_HEADER]: "true",
				},
				body: JSON.stringify(input),
			});
		} catch (err) {
			// Stalled recovery dispatches it again.
			logger.warn(
				`Failed to dispatch workflow execution ${executionId}: ${err instanceof Error ? err.message : String(err)}`,
			);
			return false;
		}

		const result = (await response
			.json()
			.catch(() => ({}))) as WorkflowDispatchResult;
		if (result.acknowledgementPending === true) {
			try {
				db.prepare(
					"UPDATE workflow_executions SET error = ?, resume_at = NULL WHERE id = ? AND status = 'running'",
				).run(WORKFLOW_ACKNOWLEDGEMENT_PENDING, executionId);
			} catch (error) {
				logger.warn(
					`Failed to persist uncertain workflow acknowledgement: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			return false;
		}
		if (!response.ok || result.success === false) {
			// The runtime marks the execution failed itself; this covers a
			// worker that failed before the runtime ran.
			markFailed(
				executionId,
				result.error ?? `Worker returned ${String(response.status)}`,
			);
			return false;
		}
		if (result.suspended !== true) {
			return false;
		}

		const resumeAt =
			typeof result.resumeAt === "number" && Number.isFinite(result.resumeAt)
				? result.resumeAt
				: null;
		if (resumeAt === null || resumeAt <= Date.now()) {
			return true;
		}
		// Sleeping does not count toward the workflow's timeout.
		db.prepare(
			`UPDATE workflow_executions
			 SET resume_at = ?, dispatched_at = NULL, started_at = started_at + ?
			 WHERE id = ? AND status = 'running'`,
		).run(resumeAt, Math.round((resumeAt - Date.now()) / 1000), executionId);
		return false;
	};

	return {
		hasDefaultTarget: workerUrl !== undefined,
		isActive: (executionId) => active.has(executionId),
		async dispatch(executionId) {
			if (active.has(executionId)) {
				return;
			}
			active.add(executionId);
			try {
				for (let i = 0; i < MAX_CONSECUTIVE_INVOCATIONS; i++) {
					if (!(await runInvocation(executionId))) {
						return;
					}
				}
				// Hand the execution to the resume poller so one long workflow
				// cannot loop here forever.
				db.prepare(
					`UPDATE workflow_executions SET resume_at = ? WHERE id = ? AND status = 'running'`,
				).run(Date.now(), executionId);
			} finally {
				active.delete(executionId);
			}
		},
	};
}

/** Dispatches executions whose step.sleep() has ended. */
export function startWorkflowResumePolling(
	db: SqliteDatabase,
	dispatcher: WorkflowDispatcher,
	intervalMs = 1000,
): NodeJS.Timeout {
	return setInterval(() => {
		try {
			const due = db
				.prepare(
					`SELECT id FROM workflow_executions
					 WHERE status = 'running' AND resume_at IS NOT NULL AND resume_at <= ? AND COALESCE(error, '') <> ?
					 ORDER BY created_at`,
				)
				.all(Date.now(), WORKFLOW_ACKNOWLEDGEMENT_PENDING) as Array<{
				id: string;
			}>;
			for (const { id } of due) {
				void dispatcher.dispatch(id);
			}
		} catch (err) {
			logger.warn(
				`Failed to resume sleeping workflows: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}, intervalMs);
}

export function createWorkflowHandlers(
	db: SqliteDatabase,
	dispatcher?: WorkflowDispatcher,
) {
	const triggerHandler = async (c: Context) => {
		try {
			const body: {
				workflowName: string;
				input: unknown;
				// Where the Next.js dev handler wants executions sent.
				dispatchUrl?: string;
			} = await c.req.json();
			const { workflowName, input } = body;
			const dispatchUrl =
				typeof body.dispatchUrl === "string" && isLoopbackUrl(body.dispatchUrl)
					? body.dispatchUrl
					: null;

			const id = randomUUID();
			const now = Math.floor(Date.now() / 1000);

			db.prepare(
				`INSERT INTO workflow_executions (id, workflow_name, status, input, started_at, created_at, dispatch_url)
				 VALUES (?, ?, 'running', ?, ?, ?, ?)`,
			).run(id, workflowName, JSON.stringify(input), now, now, dispatchUrl);

			const dispatched =
				dispatcher !== undefined &&
				(dispatcher.hasDefaultTarget || dispatchUrl !== null);
			if (dispatched) {
				void dispatcher.dispatch(id);
			}

			return c.json({ success: true, executionId: id, dispatched });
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
					`SELECT step_name, step_index, status, output, error, duration_ms, attempt, max_retries
					 FROM workflow_steps WHERE execution_id = ? ORDER BY step_index`,
				)
				.all(executionId) as Array<{
				step_name: string;
				step_index: number;
				status: string;
				output: string | null;
				error: string | null;
				duration_ms: number | null;
				attempt: number | null;
				max_retries: number | null;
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
						input: s.output
							? extractStepInput(JSON.parse(s.output) as unknown)
							: null,
						output: s.output
							? extractStepOutput(JSON.parse(s.output) as unknown)
							: null,
						error: s.error,
						durationMs: s.duration_ms,
						attempt: s.attempt,
						maxRetries: s.max_retries,
						retryAttempts: s.output
							? extractStepRetryAttempts(JSON.parse(s.output) as unknown)
							: [],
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
				input?: unknown;
			} = await c.req.json();
			const { executionId, stepName, stepIndex, input } = body;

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
						? extractStepOutput(JSON.parse(existing.output) as unknown)
						: null,
				});
			}

			const now = Math.floor(Date.now() / 1000);

			if (existing) {
				// Step exists but was not completed (e.g. worker crashed mid-step).
				// Reset it to running so the handler re-executes it.
				// Bump created_at so timeout enforcement treats resumed steps as freshly started.
				db.prepare(
					`UPDATE workflow_steps SET status = 'running', output = ?, error = NULL, created_at = ? WHERE execution_id = ? AND step_name = ? AND step_index = ?`,
				).run(
					serializeStepPayload(
						buildStoredStepIoPayload({
							input:
								input ??
								(existing.output
									? extractStepInput(JSON.parse(existing.output) as unknown)
									: undefined),
							output: existing.output
								? (extractStepOutput(JSON.parse(existing.output) as unknown) ??
									undefined)
								: undefined,
							retryAttempts: existing.output
								? extractStepRetryAttempts(
										JSON.parse(existing.output) as unknown,
									)
								: [],
						}),
					),
					now,
					executionId,
					stepName,
					stepIndex,
				);
			} else {
				db.prepare(
					`INSERT INTO workflow_steps (execution_id, step_name, step_index, status, output, created_at)
					 VALUES (?, ?, ?, 'running', ?, ?)`,
				).run(
					executionId,
					stepName,
					stepIndex,
					serializeStepPayload(buildStoredStepIoPayload({ input })),
					now,
				);
			}

			return c.json({ success: true, alreadyCompleted: false });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ success: false, error: message }, 500);
		}
	};

	const stepRetryHandler = async (c: Context) => {
		try {
			const body: {
				executionId: string;
				stepName: string;
				stepIndex?: number;
				input?: unknown;
				error: string;
				durationMs: number;
				attempt: number;
				maxRetries: number;
			} = await c.req.json();
			const {
				executionId,
				stepName,
				stepIndex,
				input,
				error,
				durationMs,
				attempt,
				maxRetries,
			} = body;

			const existing = db
				.prepare(
					`SELECT output FROM workflow_steps
					 WHERE execution_id = ? AND step_name = ?`,
				)
				.get(executionId, stepName) as
				| {
						output: string | null;
				  }
				| undefined;
			const parsedOutput = existing?.output
				? (JSON.parse(existing.output) as unknown)
				: undefined;
			const storedOutput = buildStoredStepIoPayload({
				input: input ?? extractStepInput(parsedOutput),
				output: extractStepOutput(parsedOutput) ?? undefined,
				retryAttempts: [
					...extractStepRetryAttempts(parsedOutput),
					{
						attempt,
						errorMessage: error,
						durationMs: durationMs ?? null,
					},
				],
			});

			if (stepIndex !== undefined) {
				db.prepare(
					`UPDATE workflow_steps
					 SET status = 'running', output = ?, error = NULL, duration_ms = ?, attempt = ?, max_retries = ?
					 WHERE execution_id = ? AND step_name = ? AND step_index = ?`,
				).run(
					serializeStepPayload(storedOutput),
					durationMs,
					attempt,
					maxRetries,
					executionId,
					stepName,
					stepIndex,
				);
			} else {
				db.prepare(
					`UPDATE workflow_steps
					 SET status = 'running', output = ?, error = NULL, duration_ms = ?, attempt = ?, max_retries = ?
					 WHERE execution_id = ? AND step_name = ?`,
				).run(
					serializeStepPayload(storedOutput),
					durationMs,
					attempt,
					maxRetries,
					executionId,
					stepName,
				);
			}

			return c.json({ success: true });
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
				input?: unknown;
				output: unknown;
				durationMs: number;
				attempt?: number;
				maxRetries?: number;
			} = await c.req.json();
			const {
				executionId,
				stepName,
				stepIndex,
				input,
				output,
				durationMs,
				attempt,
				maxRetries,
			} = body;

			const existing = db
				.prepare(
					`SELECT output FROM workflow_steps
					 WHERE execution_id = ? AND step_name = ?`,
				)
				.get(executionId, stepName) as
				| {
						output: string | null;
				  }
				| undefined;
			const storedOutput = buildStoredStepIoPayload({
				input:
					input ??
					(existing?.output
						? extractStepInput(JSON.parse(existing.output) as unknown)
						: undefined),
				output,
				retryAttempts: existing?.output
					? extractStepRetryAttempts(JSON.parse(existing.output) as unknown)
					: [],
			});

			if (stepIndex !== undefined) {
				db.prepare(
					`UPDATE workflow_steps
					 SET status = 'completed', output = ?, error = NULL, duration_ms = ?, attempt = ?, max_retries = ?
					 WHERE execution_id = ? AND step_name = ? AND step_index = ?`,
				).run(
					serializeStepPayload(storedOutput),
					durationMs,
					attempt ?? null,
					maxRetries ?? null,
					executionId,
					stepName,
					stepIndex,
				);
			} else {
				db.prepare(
					`UPDATE workflow_steps
					 SET status = 'completed', output = ?, error = NULL, duration_ms = ?, attempt = ?, max_retries = ?
					 WHERE execution_id = ? AND step_name = ?`,
				).run(
					serializeStepPayload(storedOutput),
					durationMs,
					attempt ?? null,
					maxRetries ?? null,
					executionId,
					stepName,
				);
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
				input?: unknown;
				error: string;
				durationMs: number;
				attempt?: number;
				maxRetries?: number;
			} = await c.req.json();
			const {
				executionId,
				stepName,
				stepIndex,
				input,
				error,
				durationMs,
				attempt,
				maxRetries,
			} = body;

			const existing = db
				.prepare(
					`SELECT output FROM workflow_steps
					 WHERE execution_id = ? AND step_name = ?`,
				)
				.get(executionId, stepName) as
				| {
						output: string | null;
				  }
				| undefined;
			const storedOutput = buildStoredStepIoPayload({
				input:
					input ??
					(existing?.output
						? extractStepInput(JSON.parse(existing.output) as unknown)
						: undefined),
				retryAttempts: existing?.output
					? extractStepRetryAttempts(JSON.parse(existing.output) as unknown)
					: [],
			});

			if (stepIndex !== undefined) {
				db.prepare(
					`UPDATE workflow_steps
					 SET status = 'failed', output = ?, error = ?, duration_ms = ?, attempt = ?, max_retries = ?
					 WHERE execution_id = ? AND step_name = ? AND step_index = ?`,
				).run(
					serializeStepPayload(storedOutput),
					error,
					durationMs,
					attempt ?? null,
					maxRetries ?? null,
					executionId,
					stepName,
					stepIndex,
				);
			} else {
				db.prepare(
					`UPDATE workflow_steps
					 SET status = 'failed', output = ?, error = ?, duration_ms = ?, attempt = ?, max_retries = ?
					 WHERE execution_id = ? AND step_name = ?`,
				).run(
					serializeStepPayload(storedOutput),
					error,
					durationMs,
					attempt ?? null,
					maxRetries ?? null,
					executionId,
					stepName,
				);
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
		stepRetryHandler,
		stepCompleteHandler,
		stepFailHandler,
		completeHandler,
		failHandler,
	};
}

/**
 * Internal stall timeout — emergency fallback for when a worker is killed unexpectedly.
 * This is NOT user-configurable; it is set via the WORKFLOW_STALL_TIMEOUT_S environment
 * variable. It should be much higher than any user-configurable workflow timeout.
 */
export const DEFAULT_STALL_TIMEOUT_S = 100 * 60; // 100 minutes

/** Per-workflow user-configurable timeouts. */
export interface WorkflowTimeouts {
	/** Per-workflow execution timeout in seconds, keyed by workflow resource name. */
	perWorkflow: Record<string, number>;
	/** Per-workflow step timeout in seconds, keyed by workflow resource name. */
	perWorkflowStep: Record<string, number>;
	/** Default workflow execution timeout. */
	defaultTimeoutS: number;
	/** Default step timeout. */
	defaultStepTimeoutS: number;
}

export function startWorkflowTimeoutEnforcement(
	db: SqliteDatabase,
	intervalMs = 5000,
	timeouts: WorkflowTimeouts,
): NodeJS.Timeout {
	let isRunning = false;
	return setInterval(
		() =>
			void (async () => {
				if (isRunning) {
					return;
				}
				isRunning = true;
				try {
					const now = Math.floor(Date.now() / 1000);

					// --- Enforce per-workflow execution timeouts ---
					// Use the minimum configured timeout as the query threshold
					const allTimeouts = [
						timeouts.defaultTimeoutS,
						...Object.values(timeouts.perWorkflow),
					];
					const minTimeoutS = Math.min(...allTimeouts);
					const queryThreshold = now - minTimeoutS;

					const timedOutCandidates = db
						.prepare(
							`SELECT id, workflow_name, started_at FROM workflow_executions
							 WHERE status = 'running' AND started_at < ? AND COALESCE(error, '') <> ?`,
						)
						.all(queryThreshold, WORKFLOW_ACKNOWLEDGEMENT_PENDING) as Array<{
						id: string;
						workflow_name: string;
						started_at: number;
					}>;

					for (const execution of timedOutCandidates) {
						const timeoutS =
							timeouts.perWorkflow[execution.workflow_name] ??
							timeouts.defaultTimeoutS;
						const threshold = now - timeoutS;
						if (execution.started_at >= threshold) {
							continue;
						}

						// Workflow exceeded its configured timeout — mark as failed
						db.prepare(
							`UPDATE workflow_executions
							 SET status = 'failed', error = ?, completed_at = ?
							 WHERE id = ? AND status = 'running'`,
						).run(
							`Workflow exceeded timeout of ${timeoutS}s`,
							now,
							execution.id,
						);
					}

					// --- Enforce per-step timeouts ---
					const allStepTimeouts = [
						timeouts.defaultStepTimeoutS,
						...Object.values(timeouts.perWorkflowStep),
					];
					const minStepTimeoutS = Math.min(...allStepTimeouts);
					const stepQueryThreshold = now - minStepTimeoutS;

					const timedOutSteps = db
						.prepare(
							`SELECT ws.id, ws.execution_id, ws.step_name, ws.step_index, ws.created_at, we.workflow_name
							 FROM workflow_steps ws
							 JOIN workflow_executions we ON we.id = ws.execution_id
							 WHERE ws.status = 'running' AND ws.created_at < ? AND COALESCE(we.error, '') <> ?`,
						)
						.all(
							stepQueryThreshold,
							WORKFLOW_ACKNOWLEDGEMENT_PENDING,
						) as Array<{
						id: number;
						execution_id: string;
						step_name: string;
						step_index: number;
						created_at: number;
						workflow_name: string;
					}>;

					for (const step of timedOutSteps) {
						const stepTimeoutS =
							timeouts.perWorkflowStep[step.workflow_name] ??
							timeouts.defaultStepTimeoutS;
						const stepThreshold = now - stepTimeoutS;
						if (step.created_at >= stepThreshold) {
							continue;
						}

						// Step exceeded its configured timeout — mark step and workflow as failed atomically
						db.transaction(() => {
							db.prepare(
								`UPDATE workflow_steps
								 SET status = 'failed', error = ?
								 WHERE id = ? AND status = 'running'`,
							).run(`Step exceeded timeout of ${stepTimeoutS}s`, step.id);

							db.prepare(
								`UPDATE workflow_executions
								 SET status = 'failed', error = ?, completed_at = ?
								 WHERE id = ? AND status = 'running'`,
							).run(
								`Step '${step.step_name}' exceeded timeout of ${stepTimeoutS}s`,
								now,
								step.execution_id,
							);
						})();
					}
				} catch (err) {
					logger.warn(
						`Failed to enforce workflow timeouts: ${err instanceof Error ? err.message : String(err)}`,
					);
				} finally {
					isRunning = false;
				}
			})(),
		intervalMs,
	);
}

/**
 * Emergency fallback for a worker killed mid-invocation: dispatches again an
 * execution whose last invocation started before the stall timeout. Sleeping
 * executions are left to the resume poller.
 */
export function startStalledWorkflowRecovery(
	db: SqliteDatabase,
	dispatcher: WorkflowDispatcher,
	intervalMs = 5000,
	stallTimeoutS: number = DEFAULT_STALL_TIMEOUT_S,
): NodeJS.Timeout {
	return setInterval(() => {
		try {
			const queryThreshold = Math.floor(Date.now() / 1000) - stallTimeoutS;
			const stalledExecutions = db
				.prepare(
					`SELECT id FROM workflow_executions
					 WHERE status = 'running' AND resume_at IS NULL
					 AND COALESCE(dispatched_at, started_at) < ? AND COALESCE(error, '') <> ?
					 AND (? OR dispatch_url IS NOT NULL)`,
				)
				.all(
					queryThreshold,
					WORKFLOW_ACKNOWLEDGEMENT_PENDING,
					dispatcher.hasDefaultTarget ? 1 : 0,
				) as Array<{
				id: string;
			}>;

			for (const { id } of stalledExecutions) {
				if (dispatcher.isActive(id)) {
					continue;
				}
				// Reset any RUNNING steps back to pending so they can re-execute
				db.prepare(
					`UPDATE workflow_steps SET status = 'pending', error = NULL
					 WHERE execution_id = ? AND status = 'running'`,
				).run(id);
				void dispatcher.dispatch(id);
			}
		} catch (err) {
			logger.warn(
				`Failed to recover stalled workflows: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}, intervalMs);
}
