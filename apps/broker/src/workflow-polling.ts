import { eq, and, inArray, sql } from "drizzle-orm";

import {
	db,
	isDatabaseUnavailableError,
	tables,
	WorkflowExecutionStatus,
	WorkflowStepExecutionStatus,
} from "@meetploy/db";
import {
	runBackgroundTask,
	recordPlatformOperation,
} from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import {
	TRACE_ID_HEADER,
	formatErrorForStorage,
	WORKFLOW_ACKNOWLEDGEMENT_PENDING,
} from "@meetploy/shared";
import { handlerInternalFetch, startPollingLoop } from "@meetploy/tools";

import { activeScopeSql, INACTIVE_SCOPE_ERROR } from "./active-scope.js";
import { jobConcurrencySql, usageHeldSql } from "./admission.js";
import { buildTrustedDeploymentHeaders } from "./delivery-headers.js";
import {
	recordWorkflowFailures,
	recordWorkflowOutcome,
	workflowFailureColumns,
} from "./operation-outcomes.js";
import { measureBrokerPoll } from "./poll-metrics.js";
import { extractStepOutput } from "./routes/workflow.js";

// Default user-configurable timeouts (should align with @meetploy/tools constants)
const DEFAULT_WORKFLOW_TIMEOUT_S =
	Number(process.env.DEFAULT_WORKFLOW_TIMEOUT_S) || 10 * 60; // 10 minutes
const DEFAULT_STEP_TIMEOUT_S =
	Number(process.env.DEFAULT_STEP_TIMEOUT_S) || 2 * 60; // 2 minutes

const WORKFLOW_POLL_INTERVAL =
	Number(process.env.WORKFLOW_POLL_INTERVAL) || 1000;
// Internal stall timeout — emergency fallback for when a worker is killed unexpectedly.
// This is NOT user-configurable; it should be much higher than any user workflow timeout.
const WORKFLOW_STALL_TIMEOUT_S =
	Number(process.env.WORKFLOW_STALL_TIMEOUT_S) || 100 * 60; // 100 minutes
// Faster reconciliation for RUNNING executions with no active steps.
// This catches cases where a run was marked RUNNING but never progressed.
const WORKFLOW_ORPHANED_RUNNING_TIMEOUT_S =
	Number(process.env.WORKFLOW_ORPHANED_RUNNING_TIMEOUT_S) || 5 * 60; // 5 minutes

// Timeout for the broker → handler workflow execution fetch (ms).
// This should be slightly above DEFAULT_WORKFLOW_TIMEOUT_S so the handler has
// time to complete, but prevents the fetch from hanging indefinitely if the
// handler process is stuck.
const HANDLER_FETCH_TIMEOUT_MS =
	(Number(process.env.DEFAULT_WORKFLOW_TIMEOUT_S) || 10 * 60) * 1000 + 30_000;

// Completed step outputs sent with a dispatch so a replaying runtime answers
// earlier steps from memory. Past this size the runtime asks the broker for
// each replayed step instead.
const MAX_REPLAY_PAYLOAD_BYTES = 4 * 1024 * 1024;
// Pending executions one claim considers when spreading dispatches over
// projects.
const WORKFLOW_CLAIM_SCAN_SIZE = 200;
const WORKFLOW_CLAIM_BATCH_SIZE = 10;
// Steps one dispatch loop runs back to back before leaving the execution to
// the next poll.
const MAX_CONSECUTIVE_INVOCATIONS = 50;

// An execution is started once its first invocation was dispatched; between
// steps it waits as pending with startedAt still set.
const STARTED_STATUSES = [
	WorkflowExecutionStatus.RUNNING,
	WorkflowExecutionStatus.PENDING,
];
const FETCH_MAX_RETRIES = 4;
const FETCH_INITIAL_BACKOFF_MS = 1000;
const RETRIABLE_STATUS_CODES = new Set([502, 503, 504]);

// Track in-flight executions for graceful shutdown
const inFlightExecutions = new Set<string>();
let isShuttingDown = false;

export function buildWorkflowExecutionHeaders(execution: {
	id: string;
	workflowId: string;
	workflowName: string;
	deploymentHost: string | null;
	sourceProjectId?: string | null;
	sourceDeploymentId?: string | null;
	traceId: string | null;
}): Record<string, string> {
	return {
		"Content-Type": "application/json",
		"X-Ploy-Workflow-Execute": execution.id,
		"X-Ploy-Workflow-Id": execution.workflowId,
		"X-Ploy-Workflow-Name": execution.workflowName,
		"X-Ploy-Host": execution.deploymentHost ?? "",
		...buildTrustedDeploymentHeaders(execution),
		[TRACE_ID_HEADER]: execution.traceId ?? execution.id,
	};
}

interface WorkflowDispatchResult {
	success?: boolean;
	acknowledgementPending?: boolean;
	error?: string;
	// Set by a runtime that stopped after a step; runtimes that predate
	// suspension run to completion and never set it.
	suspended?: boolean;
	resumeAt?: number | null;
}

/**
 * A failure the project's own workflow code reported through the runtime, as
 * opposed to a handler or network failure on the platform's side.
 */
class ProjectWorkflowError extends Error {}

/**
 * The runtime answers a workflow that threw with a 500 and
 * `{ success: false, error }`. Anything else that is not ok, such as a plain
 * text 500 or a gateway error, did not come from the workflow.
 */
function isWorkflowFailureResponse(status: number, body: string): boolean {
	if (RETRIABLE_STATUS_CODES.has(status)) {
		return false;
	}
	try {
		const result = JSON.parse(body) as WorkflowDispatchResult | null;
		return result?.success === false && typeof result.error === "string";
	} catch {
		return false;
	}
}

/**
 * Outputs of the execution's completed steps, keyed by step name, or
 * undefined when they are too large to send with the dispatch.
 */
export async function loadCompletedSteps(
	executionId: string,
): Promise<Record<string, unknown> | undefined> {
	const steps = await db.query.workflowStepExecution.findMany({
		where: {
			workflowExecutionId: { eq: executionId },
			status: WorkflowStepExecutionStatus.COMPLETED,
		},
		columns: { stepName: true, output: true },
	});
	const completed: Record<string, unknown> = {};
	for (const step of steps) {
		completed[step.stepName] = extractStepOutput(step.output);
	}
	return JSON.stringify(completed).length > MAX_REPLAY_PAYLOAD_BYTES
		? undefined
		: completed;
}

/**
 * Returns a suspended execution to the pending pool. One sleeping on
 * step.sleep() is not claimed again before `resumeAt`, and its start time moves
 * forward by the sleep so that sleeping does not count toward the workflow's
 * timeout.
 */
export async function suspendExecution(
	executionId: string,
	resumeAt: number | null | undefined,
): Promise<void> {
	const wakeAt =
		typeof resumeAt === "number" && Number.isFinite(resumeAt)
			? new Date(resumeAt)
			: null;
	await db
		.update(tables.workflowExecution)
		.set({
			status: WorkflowExecutionStatus.PENDING,
			dispatchedAt: null,
			resumeAt: wakeAt,
			...(wakeAt && wakeAt.getTime() > Date.now()
				? {
						startedAt: sql`${tables.workflowExecution.startedAt} + MAKE_INTERVAL(secs => ${(wakeAt.getTime() - Date.now()) / 1000})`,
					}
				: {}),
		})
		.where(
			and(
				eq(tables.workflowExecution.id, executionId),
				eq(tables.workflowExecution.status, WorkflowExecutionStatus.RUNNING),
			),
		);
}

export async function processWorkflowExecution(
	execution: typeof tables.workflowExecution.$inferSelect,
): Promise<void> {
	// Bounded so one long workflow returns its turn to the poller now and then.
	for (let i = 0; i < MAX_CONSECUTIVE_INVOCATIONS && !isShuttingDown; i++) {
		if (!(await runWorkflowInvocation(execution))) {
			return;
		}
	}
}

/**
 * Dispatches one invocation of the execution. Returns true when the runtime
 * stopped after a step with no sleep pending, so the next step starts right
 * away instead of waiting for the next poll.
 */
async function runWorkflowInvocation(
	execution: typeof tables.workflowExecution.$inferSelect,
): Promise<boolean> {
	inFlightExecutions.add(execution.id);
	let continueNow = false;
	let acknowledgementPending = false;

	try {
		if (!execution.deploymentHost) {
			logger.warn("Workflow execution missing deploymentHost, skipping", {
				executionId: execution.id,
			});
			// Mark as failed since we can't execute it
			await recordWorkflowOutcome(execution.id, "failure", {
				errorMessage: "Missing deployment host",
			});
			return false;
		}

		// Mark as running, but only if still pending (it may have been cancelled)
		const updated = await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.RUNNING,
				// The first dispatch starts the clock for the workflow's timeout.
				startedAt: sql`COALESCE(${tables.workflowExecution.startedAt}, NOW())`,
				dispatchedAt: new Date(),
				resumeAt: null,
			})
			.where(
				and(
					eq(tables.workflowExecution.id, execution.id),
					eq(tables.workflowExecution.status, WorkflowExecutionStatus.PENDING),
				),
			)
			.returning({ id: tables.workflowExecution.id });

		if (updated.length === 0) {
			logger.info(
				"Workflow execution was cancelled or updated before processing, skipping",
				{ executionId: execution.id },
			);
			return false;
		}

		// Call the handler to execute the workflow with exponential backoff retry
		// on network errors and transient 5xx responses (1s, 2s, 4s, 8s).
		// Only 502/503/504 are retried — 500 indicates a real handler error.
		// Note: We use X-Ploy-Host instead of Host header because Node.js fetch
		// may not allow setting the Host header directly
		let response: Response | undefined;
		const body = JSON.stringify({
			input: execution.input,
			suspendable: true,
			completedSteps: await loadCompletedSteps(execution.id),
		});

		for (let attempt = 0; attempt < FETCH_MAX_RETRIES; attempt++) {
			if (isShuttingDown) {
				throw new Error("Retry aborted: broker is shutting down");
			}

			try {
				response = await handlerInternalFetch(
					execution.deploymentHost,
					"/_ploy/workflow/execute",
					{
						method: "POST",
						headers: buildWorkflowExecutionHeaders(execution),
						body,
						signal: AbortSignal.timeout(HANDLER_FETCH_TIMEOUT_MS),
					},
				);
			} catch (error) {
				recordPlatformOperation("workflow_attempt", "failure");
				// Network-level failure (DNS, connection refused, etc.)
				if (attempt < FETCH_MAX_RETRIES - 1) {
					const backoffMs = FETCH_INITIAL_BACKOFF_MS * 2 ** attempt;
					logger.warn("Workflow handler fetch failed, retrying", {
						executionId: execution.id,
						attempt: attempt + 1,
						maxRetries: FETCH_MAX_RETRIES,
						error: error instanceof Error ? error.message : String(error),
						backoffMs,
					});
					await new Promise((resolve) => setTimeout(resolve, backoffMs));
					continue;
				}
				throw error;
			}

			// Only retry transient gateway errors (502/503/504).
			// 500 indicates a real handler/workflow error — don't retry.
			if (
				RETRIABLE_STATUS_CODES.has(response.status) &&
				attempt < FETCH_MAX_RETRIES - 1
			) {
				recordPlatformOperation("workflow_attempt", "failure");
				const backoffMs = FETCH_INITIAL_BACKOFF_MS * 2 ** attempt;
				logger.warn("Workflow handler returned transient error, retrying", {
					executionId: execution.id,
					attempt: attempt + 1,
					maxRetries: FETCH_MAX_RETRIES,
					status: response.status,
					backoffMs,
				});
				await new Promise((resolve) => setTimeout(resolve, backoffMs));
				continue;
			}

			break;
		}

		if (!response!.ok) {
			recordPlatformOperation("workflow_attempt", "failure");
			const errorText = await response!.text();
			const message = `Handler returned ${response!.status}: ${errorText}`;
			throw isWorkflowFailureResponse(response!.status, errorText)
				? new ProjectWorkflowError(message)
				: new Error(message);
		}

		let result: WorkflowDispatchResult;
		try {
			result = (await response!.json()) as WorkflowDispatchResult;
		} catch (error) {
			recordPlatformOperation("workflow_attempt", "failure");
			throw error;
		}
		recordPlatformOperation(
			"workflow_attempt",
			result.success || result.acknowledgementPending ? "success" : "failure",
		);
		if (result.acknowledgementPending === true) {
			acknowledgementPending = true;
			await db
				.update(tables.workflowExecution)
				.set({ errorMessage: WORKFLOW_ACKNOWLEDGEMENT_PENDING, resumeAt: null })
				.where(
					and(
						eq(tables.workflowExecution.id, execution.id),
						eq(
							tables.workflowExecution.status,
							WorkflowExecutionStatus.RUNNING,
						),
					),
				);
			logger.warn(
				"Workflow completion acknowledgement uncertain; automatic replay paused",
				{ executionId: execution.id },
			);
			return false;
		}
		if (!result.success) {
			const message = result.error || "Workflow execution failed";
			throw result.success === false
				? new ProjectWorkflowError(message)
				: new Error(message);
		}

		if (result.suspended) {
			await suspendExecution(execution.id, result.resumeAt);
			continueNow = result.resumeAt === null || result.resumeAt === undefined;
			return continueNow;
		}

		logger.info("Workflow execution completed", {
			executionId: execution.id,
			workflowName: execution.workflowName,
		});
	} catch (error) {
		const fullError = formatErrorForStorage(error);
		const details = { executionId: execution.id, error: fullError };
		// The project gets its own failures through recordWorkflowFailures. At
		// `error` they would also raise an alert about the broker.
		if (error instanceof ProjectWorkflowError) {
			logger.warn("Workflow execution failed in project code", details);
		} else {
			logger.error("Workflow execution error", details);
		}
		if (acknowledgementPending) {
			// Even a failed hold write cannot turn an uncertain successful callback into failure.
			return false;
		}
		// The workflow runtime should have already marked it as failed
		// But let's ensure it's marked if there was a network error.
		// Only update if still RUNNING to avoid overwriting a cancellation.
		const failed = await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.FAILED,
				errorMessage: fullError,
				completedAt: new Date(),
			})
			.where(
				and(
					eq(tables.workflowExecution.id, execution.id),
					eq(tables.workflowExecution.status, WorkflowExecutionStatus.RUNNING),
				),
			)
			.returning(workflowFailureColumns());
		// The broker's own stack means nothing to the project.
		await recordWorkflowFailures(
			failed,
			error instanceof Error ? error.message : String(error),
		);
	} finally {
		inFlightExecutions.delete(execution.id);
	}

	return continueNow;
}

async function recoverStalledWorkflows(): Promise<void> {
	const stallThreshold = new Date(Date.now() - WORKFLOW_STALL_TIMEOUT_S * 1000);

	// Find RUNNING workflows whose invocation was dispatched before the stall
	// threshold
	const stalledExecutions = await db.query.workflowExecution.findMany({
		where: {
			status: WorkflowExecutionStatus.RUNNING,
			dispatchedAt: { lt: stallThreshold },
			OR: [
				{ errorMessage: { isNull: true } },
				{ errorMessage: { ne: WORKFLOW_ACKNOWLEDGEMENT_PENDING } },
			],
		},
		limit: 10,
		orderBy: (t, { asc }) => asc(t.dispatchedAt),
	});

	for (const execution of stalledExecutions) {
		logger.info("Recovering stalled workflow execution", {
			executionId: execution.id,
			workflowName: execution.workflowName,
			dispatchedAt: execution.dispatchedAt,
		});

		// Perform step and execution resets atomically
		await db.transaction(async (tx) => {
			// Reset any RUNNING steps back to PENDING so they can re-execute
			await tx
				.update(tables.workflowStepExecution)
				.set({
					status: WorkflowStepExecutionStatus.PENDING,
					errorMessage: null,
				})
				.where(
					and(
						eq(tables.workflowStepExecution.workflowExecutionId, execution.id),
						eq(
							tables.workflowStepExecution.status,
							WorkflowStepExecutionStatus.RUNNING,
						),
					),
				);

			// Reset the execution to PENDING so the poller picks it up,
			// but only if it is still RUNNING to avoid clobbering a
			// concurrently completed or failed execution.
			await tx
				.update(tables.workflowExecution)
				.set({
					status: WorkflowExecutionStatus.PENDING,
					dispatchedAt: null,
				})
				.where(
					and(
						eq(tables.workflowExecution.id, execution.id),
						sql`COALESCE(${tables.workflowExecution.errorMessage}, '') <> ${WORKFLOW_ACKNOWLEDGEMENT_PENDING}`,
						eq(
							tables.workflowExecution.status,
							WorkflowExecutionStatus.RUNNING,
						),
					),
				);
		});
	}
}

async function recoverOrphanedRunningExecutions(): Promise<void> {
	const orphanedThreshold = new Date(
		Date.now() - WORKFLOW_ORPHANED_RUNNING_TIMEOUT_S * 1000,
	);

	const staleRunningExecutions = await db.query.workflowExecution.findMany({
		where: {
			status: WorkflowExecutionStatus.RUNNING,
			dispatchedAt: { lt: orphanedThreshold },
			OR: [
				{ errorMessage: { isNull: true } },
				{ errorMessage: { ne: WORKFLOW_ACKNOWLEDGEMENT_PENDING } },
			],
		},
		limit: 10,
		orderBy: (t, { asc }) => asc(t.dispatchedAt),
	});

	for (const execution of staleRunningExecutions) {
		const [runningStep, pendingStep] = await Promise.all([
			db.query.workflowStepExecution.findFirst({
				where: {
					workflowExecutionId: { eq: execution.id },
					status: WorkflowStepExecutionStatus.RUNNING,
				},
			}),
			db.query.workflowStepExecution.findFirst({
				where: {
					workflowExecutionId: { eq: execution.id },
					status: WorkflowStepExecutionStatus.PENDING,
				},
			}),
		]);

		if (runningStep || pendingStep) {
			continue;
		}

		logger.warn("Recovering orphaned running workflow execution", {
			executionId: execution.id,
			workflowName: execution.workflowName,
			dispatchedAt: execution.dispatchedAt,
			orphanedTimeoutS: WORKFLOW_ORPHANED_RUNNING_TIMEOUT_S,
		});

		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.PENDING,
				dispatchedAt: null,
			})
			.where(
				and(
					eq(tables.workflowExecution.id, execution.id),
					sql`COALESCE(${tables.workflowExecution.errorMessage}, '') <> ${WORKFLOW_ACKNOWLEDGEMENT_PENDING}`,
					eq(tables.workflowExecution.status, WorkflowExecutionStatus.RUNNING),
				),
			);
	}
}

async function enforceWorkflowTimeouts(): Promise<void> {
	// Find started workflows, running or suspended between steps, that have
	// exceeded their configured timeout. Sleeps move startedAt forward, so time
	// spent sleeping does not count.
	// Join with the workflow table to get the per-workflow timeoutS setting.
	// Use COALESCE to fall back to the platform default if NULL.
	const timedOutExecutions = await db
		.select({
			id: tables.workflowExecution.id,
			workflowName: tables.workflowExecution.workflowName,
			timeoutS: sql<number>`COALESCE(${tables.workflow.timeoutS}, ${DEFAULT_WORKFLOW_TIMEOUT_S})`,
		})
		.from(tables.workflowExecution)
		.innerJoin(
			tables.workflow,
			eq(tables.workflowExecution.workflowId, tables.workflow.id),
		)
		.where(
			and(
				inArray(tables.workflowExecution.status, STARTED_STATUSES),
				sql`COALESCE(${tables.workflowExecution.errorMessage}, '') <> ${WORKFLOW_ACKNOWLEDGEMENT_PENDING}`,
				sql`${tables.workflowExecution.startedAt} < NOW() - MAKE_INTERVAL(secs => COALESCE(${tables.workflow.timeoutS}, ${DEFAULT_WORKFLOW_TIMEOUT_S}))`,
			),
		)
		.limit(10);

	for (const execution of timedOutExecutions) {
		logger.info("Workflow exceeded timeout, marking as failed", {
			executionId: execution.id,
			workflowName: execution.workflowName,
			timeoutS: execution.timeoutS,
		});

		const failed = await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.FAILED,
				errorMessage: `Workflow exceeded timeout of ${execution.timeoutS}s`,
				completedAt: new Date(),
			})
			.where(
				and(
					eq(tables.workflowExecution.id, execution.id),
					sql`COALESCE(${tables.workflowExecution.errorMessage}, '') <> ${WORKFLOW_ACKNOWLEDGEMENT_PENDING}`,
					inArray(tables.workflowExecution.status, STARTED_STATUSES),
				),
			)
			.returning(workflowFailureColumns());
		await recordWorkflowFailures(
			failed,
			`Workflow exceeded timeout of ${execution.timeoutS}s`,
		);
	}
}

async function enforceStepTimeouts(): Promise<void> {
	// Find RUNNING steps that have exceeded their workflow's configured step timeout.
	// Join through workflowExecution → workflow to get the stepTimeoutS setting.
	const timedOutSteps = await db
		.select({
			stepId: tables.workflowStepExecution.id,
			stepName: tables.workflowStepExecution.stepName,
			executionId: tables.workflowStepExecution.workflowExecutionId,
			stepTimeoutS: sql<number>`COALESCE(${tables.workflow.stepTimeoutS}, ${DEFAULT_STEP_TIMEOUT_S})`,
		})
		.from(tables.workflowStepExecution)
		.innerJoin(
			tables.workflowExecution,
			eq(
				tables.workflowStepExecution.workflowExecutionId,
				tables.workflowExecution.id,
			),
		)
		.innerJoin(
			tables.workflow,
			eq(tables.workflowExecution.workflowId, tables.workflow.id),
		)
		.where(
			and(
				eq(
					tables.workflowStepExecution.status,
					WorkflowStepExecutionStatus.RUNNING,
				),
				sql`COALESCE(${tables.workflowExecution.errorMessage}, '') <> ${WORKFLOW_ACKNOWLEDGEMENT_PENDING}`,
				sql`${tables.workflowStepExecution.createdAt} < NOW() - MAKE_INTERVAL(secs => COALESCE(${tables.workflow.stepTimeoutS}, ${DEFAULT_STEP_TIMEOUT_S}))`,
			),
		)
		.limit(10);

	for (const step of timedOutSteps) {
		logger.info("Step exceeded timeout, marking step and workflow as failed", {
			stepId: step.stepId,
			stepName: step.stepName,
			executionId: step.executionId,
			stepTimeoutS: step.stepTimeoutS,
		});

		// Mark the step as failed
		await db
			.update(tables.workflowStepExecution)
			.set({
				status: WorkflowStepExecutionStatus.FAILED,
				errorMessage: `Step exceeded timeout of ${step.stepTimeoutS}s`,
			})
			.where(
				and(
					eq(tables.workflowStepExecution.id, step.stepId),
					sql`EXISTS (SELECT 1 FROM ${tables.workflowExecution} WHERE ${tables.workflowExecution.id} = ${tables.workflowStepExecution.workflowExecutionId} AND COALESCE(${tables.workflowExecution.errorMessage}, '') <> ${WORKFLOW_ACKNOWLEDGEMENT_PENDING})`,
					eq(
						tables.workflowStepExecution.status,
						WorkflowStepExecutionStatus.RUNNING,
					),
				),
			);

		// Mark the parent workflow execution as failed
		const failed = await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.FAILED,
				errorMessage: `Step '${step.stepName}' exceeded timeout of ${step.stepTimeoutS}s`,
				completedAt: new Date(),
			})
			.where(
				and(
					eq(tables.workflowExecution.id, step.executionId),
					sql`COALESCE(${tables.workflowExecution.errorMessage}, '') <> ${WORKFLOW_ACKNOWLEDGEMENT_PENDING}`,
					eq(tables.workflowExecution.status, WorkflowExecutionStatus.RUNNING),
				),
			)
			.returning(workflowFailureColumns());
		await recordWorkflowFailures(
			failed,
			`Step '${step.stepName}' exceeded timeout of ${step.stepTimeoutS}s`,
		);
	}
}

/**
 * Cancel pending and running executions of a deleted project or organization so
 * they are never dispatched (or re-dispatched by the recovery stages).
 */
export async function cancelInactiveExecutions(): Promise<string[]> {
	const cancelled = await db.execute(sql`
		with inactive as (
			select workflow_execution.id from workflow_execution
			where workflow_execution.status in (${WorkflowExecutionStatus.PENDING}, ${WorkflowExecutionStatus.RUNNING})
				and not ${activeScopeSql(
					sql`(select workflow.organization_id from workflow where workflow.id = workflow_execution.workflow_id)`,
					sql`workflow_execution.source_project_id`,
				)}
			limit 100
		)
		update workflow_execution
		set status = ${WorkflowExecutionStatus.CANCELLED},
			error_message = ${INACTIVE_SCOPE_ERROR},
			completed_at = now(),
			updated_at = now()
		from inactive
		where workflow_execution.id = inactive.id
			and workflow_execution.status in (${WorkflowExecutionStatus.PENDING}, ${WorkflowExecutionStatus.RUNNING})
		returning workflow_execution.id
	`);

	const ids = (cancelled.rows as unknown as { id: string }[]).map(
		(row) => row.id,
	);
	if (ids.length > 0) {
		logger.info("Cancelled workflow executions of deleted projects", {
			count: ids.length,
		});
	}
	return ids;
}

/**
 * Pending executions to dispatch now. Each project may have only its plan's
 * number of executions running, and an execution sleeping on step.sleep()
 * waits for its resume time. Suspended executions keep their creation order,
 * so a resumed workflow goes ahead of newer ones.
 */
export async function findDispatchableExecutions(): Promise<
	(typeof tables.workflowExecution.$inferSelect)[]
> {
	const scopeKey = (alias: string) =>
		sql.raw(`coalesce(${alias}.source_project_id, ${alias}.workflow_id)`);
	const cap = () => jobConcurrencySql("workflow", sql`candidate_org.plan`);
	const result = await db.execute(sql`
		with running as materialized (
			select ${scopeKey("r")} as scope_key, count(*)::int as n
			from workflow_execution r
			where r.status = ${WorkflowExecutionStatus.RUNNING}
			group by 1
		), candidates as materialized (
			select
				we.id,
				we.created_at,
				${scopeKey("we")} as scope_key,
				${cap()} - coalesce(running.n, 0) as slots
			from workflow_execution we
			left join workflow candidate_workflow
				on candidate_workflow.id = we.workflow_id
			left join organization candidate_org
				on candidate_org.id = candidate_workflow.organization_id
			left join running on running.scope_key = ${scopeKey("we")}
			where we.status = ${WorkflowExecutionStatus.PENDING}
				and (we.resume_at is null or we.resume_at <= now())
				and coalesce(running.n, 0) < ${cap()}
				and not ${usageHeldSql(sql`candidate_org.usage_limited_at`)}
			order by we.created_at
			limit ${WORKFLOW_CLAIM_SCAN_SIZE}
		)
		select id from (
			select
				candidates.*,
				row_number() over (partition by scope_key order by created_at) as rn
			from candidates
		) ranked
		where rn <= slots
		order by created_at
		limit ${WORKFLOW_CLAIM_BATCH_SIZE}
	`);
	const ids = (result.rows as unknown as { id: string }[]).map((row) => row.id);
	if (ids.length === 0) {
		return [];
	}
	return await db.query.workflowExecution.findMany({
		where: { id: { in: ids } },
		orderBy: (t, { asc }) => asc(t.createdAt),
	});
}

async function claimPendingExecutions(): Promise<void> {
	const pendingExecutions = await findDispatchableExecutions();

	for (const execution of pendingExecutions) {
		// Don't start new executions during shutdown
		if (isShuttingDown) {
			break;
		}
		if (inFlightExecutions.has(execution.id)) {
			continue;
		}

		// Process each execution (don't await to allow parallel processing)
		processWorkflowExecution(execution).catch((error) => {
			logger.error("Unexpected error processing workflow", {
				executionId: execution.id,
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}
}

// Every stage runs against the same database, so a single outage used to
// produce one alert per stage per second. Stages stay independently isolated —
// a logic bug in one must not stop the others from running — but their failures
// are collected into a single error for the cycle, and once the database itself
// is unreachable the remaining stages are skipped instead of each burning a
// connection-acquire timeout.
const POLL_STAGES: { name: string; run: () => Promise<void> }[] = [
	// Enforce user-configurable timeouts
	{ name: "enforceWorkflowTimeouts", run: enforceWorkflowTimeouts },
	{ name: "enforceStepTimeouts", run: enforceStepTimeouts },
	// Recover stalled workflows (emergency fallback for killed workers)
	{ name: "recoverStalledWorkflows", run: recoverStalledWorkflows },
	// Recover orphaned RUNNING workflows with no active steps
	{
		name: "recoverOrphanedRunningExecutions",
		run: recoverOrphanedRunningExecutions,
	},
	// Stop work for deleted projects and organizations before dispatching
	{
		name: "cancelInactiveExecutions",
		run: async () => {
			await cancelInactiveExecutions();
		},
	},
	// Dispatch newly pending executions to the handler
	{ name: "claimPendingExecutions", run: claimPendingExecutions },
];

async function pollWorkflowExecutions(): Promise<void> {
	// Stop polling during shutdown
	if (isShuttingDown) {
		return;
	}

	const failures: { stage: string; error: unknown }[] = [];

	for (const stage of POLL_STAGES) {
		if (isShuttingDown) {
			break;
		}

		try {
			await stage.run();
		} catch (error) {
			failures.push({ stage: stage.name, error });

			if (isDatabaseUnavailableError(error)) {
				break;
			}
		}
	}

	if (failures.length === 0) {
		return;
	}

	const summary = failures
		.map(
			({ stage, error }) =>
				`${stage}: ${error instanceof Error ? error.message : String(error)}`,
		)
		.join("; ");

	throw new Error(
		`${failures.length} of ${POLL_STAGES.length} workflow poll stages failed — ${summary}`,
		{ cause: failures[0].error },
	);
}

async function markInFlightStepsAsPending(): Promise<void> {
	if (inFlightExecutions.size === 0) {
		return;
	}

	logger.info(
		"Marking in-flight workflow steps as pending for graceful shutdown",
		{
			executionCount: inFlightExecutions.size,
		},
	);

	for (const executionId of inFlightExecutions) {
		try {
			await db.transaction(async (tx) => {
				// Reset any RUNNING steps back to PENDING
				await tx
					.update(tables.workflowStepExecution)
					.set({
						status: WorkflowStepExecutionStatus.PENDING,
						errorMessage: null,
					})
					.where(
						and(
							eq(tables.workflowStepExecution.workflowExecutionId, executionId),
							eq(
								tables.workflowStepExecution.status,
								WorkflowStepExecutionStatus.RUNNING,
							),
						),
					);

				// Reset execution to PENDING so another worker can pick it up
				await tx
					.update(tables.workflowExecution)
					.set({
						status: WorkflowExecutionStatus.PENDING,
						dispatchedAt: null,
					})
					.where(
						and(
							eq(tables.workflowExecution.id, executionId),
							sql`COALESCE(${tables.workflowExecution.errorMessage}, '') <> ${WORKFLOW_ACKNOWLEDGEMENT_PENDING}`,
							eq(
								tables.workflowExecution.status,
								WorkflowExecutionStatus.RUNNING,
							),
						),
					);
			});
		} catch (error) {
			logger.error("Failed to mark in-flight execution as pending", {
				executionId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}

export function startWorkflowPolling(): () => Promise<void> {
	const loop = startPollingLoop({
		name: "workflow-executions",
		intervalMs: WORKFLOW_POLL_INTERVAL,
		poll: () =>
			runBackgroundTask(
				{ serviceName: "ploy-broker", action: "poll-workflows" },
				() => measureBrokerPoll("workflow_poll", pollWorkflowExecutions),
			),
	});

	// Return cleanup function for graceful shutdown
	return async () => {
		isShuttingDown = true;
		await loop.stop();

		logger.info("Workflow polling stopped, waiting for in-flight executions", {
			inFlightCount: inFlightExecutions.size,
		});

		// Wait for in-flight executions to finish (max 30s)
		const shutdownTimeout = 30000;
		const startTime = Date.now();

		while (
			inFlightExecutions.size > 0 &&
			Date.now() - startTime < shutdownTimeout
		) {
			await new Promise((resolve) => {
				setTimeout(resolve, 100);
			});
		}

		// Mark any remaining in-flight steps as PENDING so another worker picks them up
		await markInFlightStepsAsPending();

		logger.info("Workflow polling cleanup complete");
	};
}
