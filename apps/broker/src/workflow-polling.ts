import { eq, and, inArray, lt, sql, type SQL } from "drizzle-orm";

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
	memoryLimitAnswer,
	PAUSED_WORKER_RETRY_MS,
	WORKFLOW_ACKNOWLEDGEMENT_PENDING,
	WORKFLOW_DISPATCH_HEADER,
} from "@meetploy/shared";
import {
	handlerInternalFetch,
	startPollingLoop,
	wasNeverSent,
} from "@meetploy/tools";

import { activeScopeSql, INACTIVE_SCOPE_ERROR } from "./active-scope.js";
import { jobConcurrencySql, usageHeldSql } from "./admission.js";
import { buildTrustedDeploymentHeaders } from "./delivery-headers.js";
import { InFlightWork } from "./in-flight.js";
import {
	recordWorkflowFailures,
	recordWorkflowOutcome,
	workflowFailureColumns,
} from "./operation-outcomes.js";
import { PROCESS_STARTED_AT, type PollingOptions } from "./other-brokers.js";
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

// How much longer than the workflow's own timeout the broker waits for the
// handler. By then the workflow has failed, so the call is not repeated.
const HANDLER_CALL_GRACE_S = 30;

/**
 * How long after its start a broker that takes over from another one leaves
 * executions without an active step alone. The other broker may still run them,
 * and only that one knows.
 */
const TAKE_OVER_MS = 5 * 60 * 1000;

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
const ACTIVE_STEP_STATUSES = [
	WorkflowStepExecutionStatus.RUNNING,
	WorkflowStepExecutionStatus.PENDING,
];
const CUT_OFF =
	"the connection to its handler broke, most likely because the handler was stopped or restarted";
// Why a running step may never report a result. Kept as its error message, for
// the project and for the broker that fails it at its limit, until it ends.
const STEP_CUT_OFF = `Cut off: ${CUT_OFF}. If the handler still runs, the step can still finish.`;
const STEP_UNWATCHED =
	"Ploy was restarted while this step ran and no longer watches it. The step can still finish.";
const FETCH_MAX_RETRIES = 4;
const FETCH_INITIAL_BACKOFF_MS = 1000;
const RETRIABLE_STATUS_CODES = new Set([502, 503, 504]);

// The executions this process has an invocation in flight for, with the time it
// dispatched them. That time identifies the invocation: once another broker has
// dispatched the execution again, this process must not write its outcome.
const inFlightExecutions = new Map<string, Date>();
// The dispatches of this process whose execution still runs although their call
// has ended: it was cut off, or its end could not be saved, for example because
// the database was unavailable. No other broker knows that they ended.
const knownEnds = new Map<string, Date>();
// The tries used up by executions that wait until their worker is no longer
// paused. An execution that fills the memory itself must not get new ones.
const attemptsBeforePause = new Map<string, number>();
const dispatches = new InFlightWork();
let isShuttingDown = false;

/** True for an execution that has no step in one of `statuses`. */
function hasNoStep(
	statuses: WorkflowStepExecutionStatus[],
	execution = tables.workflowExecution,
): SQL {
	return sql`NOT EXISTS (SELECT 1 FROM ${tables.workflowStepExecution} WHERE ${tables.workflowStepExecution.workflowExecutionId} = ${execution.id} AND ${inArray(tables.workflowStepExecution.status, statuses)})`;
}

function isOwnInvocation(executionId: string, dispatchedAt: Date) {
	return and(
		eq(tables.workflowExecution.id, executionId),
		eq(tables.workflowExecution.status, WorkflowExecutionStatus.RUNNING),
		eq(tables.workflowExecution.dispatchedAt, dispatchedAt),
	);
}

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
 * timeout. Does nothing if the execution was dispatched again since
 * `dispatchedAt`.
 */
export async function suspendExecution(
	executionId: string,
	resumeAt: number | null | undefined,
	dispatchedAt: Date,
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
		.where(isOwnInvocation(executionId, dispatchedAt));
}

/**
 * Notes on the running steps of a dispatch why no result may come. Without the
 * note they fail as steps that took too long, so an error is only logged.
 */
async function noteOnRunningSteps(
	executionId: string,
	dispatchedAt: Date,
	note: string,
): Promise<void> {
	try {
		await db
			.update(tables.workflowStepExecution)
			.set({ errorMessage: note })
			.where(
				and(
					eq(tables.workflowStepExecution.workflowExecutionId, executionId),
					eq(
						tables.workflowStepExecution.status,
						WorkflowStepExecutionStatus.RUNNING,
					),
					sql`EXISTS (SELECT 1 FROM ${tables.workflowExecution} WHERE ${isOwnInvocation(executionId, dispatchedAt)})`,
				),
			);
	} catch (error) {
		logger.warn("Failed to note why a workflow step may not finish", {
			executionId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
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
	const dispatchedAt = new Date();
	inFlightExecutions.set(execution.id, dispatchedAt);
	const firstAttempt = attemptsBeforePause.get(execution.id) ?? 0;
	attemptsBeforePause.delete(execution.id);
	let continueNow = false;
	let acknowledgementPending = false;
	let endSaved = true;
	let cutOff = false;
	// Whether the handler may go on running a call that got no answer of its own.
	let mayStillRun = false;
	// Whether the worker was stopped during a call, and its running step with it.
	let workerStopped = false;
	// A step may still be running after a gateway error; it must not start a
	// second time.
	const noStepRuns = () =>
		workerStopped && !mayStillRun
			? undefined
			: hasNoStep([WorkflowStepExecutionStatus.RUNNING]);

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
				dispatchedAt,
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

		const workflow = await db.query.workflow.findFirst({
			where: { id: execution.workflowId },
			columns: { timeoutS: true },
		});
		const callLimitMs =
			((workflow?.timeoutS ?? DEFAULT_WORKFLOW_TIMEOUT_S) +
				HANDLER_CALL_GRACE_S) *
			1000;

		for (let attempt = firstAttempt; attempt < FETCH_MAX_RETRIES; attempt++) {
			if (isShuttingDown) {
				await returnToPending(execution.id, dispatchedAt, {
					condition: noStepRuns(),
				});
				return false;
			}

			const signal = AbortSignal.timeout(callLimitMs);
			try {
				response = await handlerInternalFetch(
					execution.deploymentHost,
					"/_ploy/workflow/execute",
					{
						method: "POST",
						headers: {
							...buildWorkflowExecutionHeaders(execution),
							[WORKFLOW_DISPATCH_HEADER]: String(dispatchedAt.getTime()),
						},
						body,
						signal,
					},
					() => (mayStillRun = true),
				);
			} catch (error) {
				recordPlatformOperation("workflow_attempt", "failure");
				if (!wasNeverSent(error)) {
					mayStillRun = true;
					if (signal.aborted) {
						throw error;
					}
					cutOff = true;
					// The handler may still run it and save its steps, so the execution
					// keeps running. If the handler is gone, the recovery dispatches it
					// again; that refuses the steps of a handler that is not.
					logger.warn("Workflow handler call was cut off", {
						executionId: execution.id,
						error: formatErrorForStorage(error),
					});
					await noteOnRunningSteps(execution.id, dispatchedAt, STEP_CUT_OFF);
					return false;
				}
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

			const memoryLimit = memoryLimitAnswer(response);
			workerStopped ||= memoryLimit === "stopped";
			// Above 500 a gateway may have answered in place of the handler.
			mayStillRun ||= response.status > 500 && !memoryLimit;

			// The worker was not started, and the pause outlasts the retries below.
			if (
				memoryLimit === "paused" &&
				(await returnToPending(execution.id, dispatchedAt, {
					condition: noStepRuns(),
					resumeAt: new Date(Date.now() + PAUSED_WORKER_RETRY_MS),
				}))
			) {
				attemptsBeforePause.set(execution.id, attempt);
				recordPlatformOperation("workflow_attempt", "failure");
				logger.warn("Worker is paused at its memory limit, workflow waits", {
					executionId: execution.id,
				});
				return false;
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
				.where(isOwnInvocation(execution.id, dispatchedAt));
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
			await suspendExecution(execution.id, result.resumeAt, dispatchedAt);
			continueNow = result.resumeAt === null || result.resumeAt === undefined;
			return continueNow;
		}

		logger.info("Workflow execution completed", {
			executionId: execution.id,
			workflowName: execution.workflowName,
		});
	} catch (error) {
		endSaved = false;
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
		// Only update if still RUNNING this invocation, to avoid overwriting a
		// cancellation or another broker's run.
		const failed = await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.FAILED,
				errorMessage: fullError,
				completedAt: new Date(),
			})
			.where(isOwnInvocation(execution.id, dispatchedAt))
			.returning(workflowFailureColumns());
		endSaved = true;
		// The broker's own stack means nothing to the project.
		await recordWorkflowFailures(
			failed,
			error instanceof Error ? error.message : String(error),
		);
	} finally {
		inFlightExecutions.delete(execution.id);
		if (cutOff || (!endSaved && !mayStillRun)) {
			knownEnds.set(execution.id, dispatchedAt);
		}
	}

	return continueNow;
}

/**
 * Returns a running execution that meets `condition` to the pending pool, along
 * with its running steps, so that they are executed again, not before
 * `resumeAt`. The execution goes first: its steps are reset only if it was.
 * Returns whether it was.
 */
async function returnToPendingIf(
	executionId: string,
	condition: SQL | undefined,
	resumeAt: Date | null = null,
): Promise<boolean> {
	return await db.transaction(async (tx) => {
		const returned = await tx
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.PENDING,
				dispatchedAt: null,
				resumeAt,
			})
			.where(
				and(
					eq(tables.workflowExecution.id, executionId),
					sql`COALESCE(${tables.workflowExecution.errorMessage}, '') <> ${WORKFLOW_ACKNOWLEDGEMENT_PENDING}`,
					eq(tables.workflowExecution.status, WorkflowExecutionStatus.RUNNING),
					condition,
				),
			)
			.returning({ id: tables.workflowExecution.id });
		if (returned.length === 0) {
			return false;
		}
		await tx
			.update(tables.workflowStepExecution)
			.set({ status: WorkflowStepExecutionStatus.PENDING, errorMessage: null })
			.where(
				and(
					eq(tables.workflowStepExecution.workflowExecutionId, executionId),
					eq(
						tables.workflowStepExecution.status,
						WorkflowStepExecutionStatus.RUNNING,
					),
				),
			);
		return true;
	});
}

/**
 * Gives up this process's invocation so that another one starts, on this broker
 * or the next.
 */
async function returnToPending(
	executionId: string,
	dispatchedAt: Date,
	{ condition, resumeAt }: { condition?: SQL; resumeAt?: Date } = {},
): Promise<boolean> {
	return await returnToPendingIf(
		executionId,
		and(eq(tables.workflowExecution.dispatchedAt, dispatchedAt), condition),
		resumeAt,
	);
}

/** No call of this dispatch can still be open, whichever broker made it. */
const isPastCallLimit = (execution: typeof tables.workflowExecution) => sql`
	${execution.dispatchedAt} < NOW() - MAKE_INTERVAL(secs => ${HANDLER_CALL_GRACE_S} + COALESCE(
		(SELECT ${tables.workflow.timeoutS} FROM ${tables.workflow} WHERE ${tables.workflow.id} = ${execution.workflowId}),
		${DEFAULT_WORKFLOW_TIMEOUT_S}
	))
`;

export async function recoverStalledWorkflows(): Promise<void> {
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

		// Another broker may have recovered and dispatched it since it was read.
		await returnToPendingIf(
			execution.id,
			lt(tables.workflowExecution.dispatchedAt, stallThreshold),
		);
	}
}

/**
 * Returns executions that run without an active step to the pending pool. An
 * invocation may also spend this long outside steps, so the ones this process
 * has in flight are left alone and, with `otherBrokers`, those another broker
 * may have in flight as well: all of them while this process takes over, and
 * later those dispatched since, until no call can still be open. The ones that
 * this process knows to have ended need not wait for that.
 */
export async function recoverOrphanedRunningExecutions(
	{ otherBrokers = false }: PollingOptions = {},
	processStartedAt = PROCESS_STARTED_AT,
): Promise<void> {
	const now = Date.now();
	const takenOverAt = processStartedAt + TAKE_OVER_MS;
	if (otherBrokers && now < takenOverAt) {
		return;
	}
	const orphanedThreshold = new Date(
		now - WORKFLOW_ORPHANED_RUNNING_TIMEOUT_S * 1000,
	);
	const stallThreshold = new Date(now - WORKFLOW_STALL_TIMEOUT_S * 1000);
	for (const [executionId, dispatchedAt] of knownEnds) {
		if (dispatchedAt < stallThreshold) {
			knownEnds.delete(executionId);
		}
	}

	const staleRunningExecutions = await db.query.workflowExecution.findMany({
		where: {
			id: { notIn: [...inFlightExecutions.keys()] },
			status: WorkflowExecutionStatus.RUNNING,
			dispatchedAt: { lt: orphanedThreshold },
			RAW: (execution) => hasNoStep(ACTIVE_STEP_STATUSES, execution),
			AND: [
				{
					OR: [
						{ errorMessage: { isNull: true } },
						{ errorMessage: { ne: WORKFLOW_ACKNOWLEDGEMENT_PENDING } },
					],
				},
				...(otherBrokers
					? [
							{
								OR: [
									{ dispatchedAt: { lt: new Date(takenOverAt) } },
									{ RAW: isPastCallLimit },
									...[...knownEnds].map(([id, dispatchedAt]) => ({
										id,
										dispatchedAt: { eq: dispatchedAt },
									})),
								],
							},
						]
					: []),
			],
		},
		limit: 10,
		orderBy: (t, { asc }) => asc(t.dispatchedAt),
	});

	for (const execution of staleRunningExecutions) {
		const recovered = await db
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
					// Another broker may have recovered and dispatched it since it was read.
					lt(tables.workflowExecution.dispatchedAt, orphanedThreshold),
					hasNoStep(ACTIVE_STEP_STATUSES),
				),
			)
			.returning({ id: tables.workflowExecution.id });
		if (recovered.length > 0) {
			logger.warn("Recovered orphaned running workflow execution", {
				executionId: execution.id,
				workflowName: execution.workflowName,
				dispatchedAt: execution.dispatchedAt,
				orphanedTimeoutS: WORKFLOW_ORPHANED_RUNNING_TIMEOUT_S,
			});
		}
	}
}

export async function enforceWorkflowTimeouts(): Promise<void> {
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
			stepNote: sql<
				string | null
			>`(SELECT ${tables.workflowStepExecution.errorMessage} FROM ${tables.workflowStepExecution} WHERE ${tables.workflowStepExecution.workflowExecutionId} = ${tables.workflowExecution.id} AND ${eq(tables.workflowStepExecution.status, WorkflowStepExecutionStatus.RUNNING)} AND ${inArray(tables.workflowStepExecution.errorMessage, [STEP_CUT_OFF, STEP_UNWATCHED])} LIMIT 1)`,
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

		const errorMessage =
			`Workflow exceeded timeout of ${execution.timeoutS}s` +
			(execution.stepNote === STEP_CUT_OFF
				? `. Its last call was cut off: ${CUT_OFF}.`
				: execution.stepNote === STEP_UNWATCHED
					? ". Ploy was restarted while its last step ran, so the step may have been cut off."
					: "");
		const failed = await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.FAILED,
				errorMessage,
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
		await recordWorkflowFailures(failed, errorMessage);
	}
}

export async function enforceStepTimeouts(): Promise<void> {
	// Find RUNNING steps that have exceeded their workflow's configured step timeout.
	// Join through workflowExecution → workflow to get the stepTimeoutS setting.
	const timedOutSteps = await db
		.select({
			stepId: tables.workflowStepExecution.id,
			stepName: tables.workflowStepExecution.stepName,
			executionId: tables.workflowStepExecution.workflowExecutionId,
			stepError: tables.workflowStepExecution.errorMessage,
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

		const reason =
			step.stepError === STEP_CUT_OFF
				? `was cut off: ${CUT_OFF}. It reported no result within its limit of ${step.stepTimeoutS}s and is not started again, because it may have done its work.`
				: `exceeded timeout of ${step.stepTimeoutS}s` +
					(step.stepError === STEP_UNWATCHED
						? ". Ploy was restarted while it ran, so it may have been cut off. It is not started again, because it may have done its work."
						: "");
		const errorMessage = `Step '${step.stepName}' ${reason}`;
		const failed = await failTimedOutStep(step, `Step ${reason}`, errorMessage);
		await recordWorkflowFailures(failed, errorMessage);
	}
}

/**
 * Fails a step at its limit, and the workflow that runs it, in one transaction.
 * Does nothing if the step has reported a result, or was started again, since it
 * was read.
 */
async function failTimedOutStep(
	{
		stepId,
		executionId,
		stepTimeoutS,
	}: { stepId: string; executionId: string; stepTimeoutS: number },
	stepError: string,
	workflowError: string,
) {
	return await db.transaction(async (tx) => {
		const [execution] = await tx
			.select({ id: tables.workflowExecution.id })
			.from(tables.workflowExecution)
			.where(
				and(
					eq(tables.workflowExecution.id, executionId),
					sql`COALESCE(${tables.workflowExecution.errorMessage}, '') <> ${WORKFLOW_ACKNOWLEDGEMENT_PENDING}`,
				),
			)
			.for("update");
		if (!execution) {
			return [];
		}
		const failedSteps = await tx
			.update(tables.workflowStepExecution)
			.set({
				status: WorkflowStepExecutionStatus.FAILED,
				errorMessage: stepError,
			})
			.where(
				and(
					eq(tables.workflowStepExecution.id, stepId),
					eq(
						tables.workflowStepExecution.status,
						WorkflowStepExecutionStatus.RUNNING,
					),
					sql`${tables.workflowStepExecution.createdAt} < NOW() - MAKE_INTERVAL(secs => ${stepTimeoutS})`,
				),
			)
			.returning({ id: tables.workflowStepExecution.id });
		if (failedSteps.length === 0) {
			return [];
		}
		return await tx
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.FAILED,
				errorMessage: workflowError,
				completedAt: new Date(),
			})
			.where(
				and(
					eq(tables.workflowExecution.id, executionId),
					eq(tables.workflowExecution.status, WorkflowExecutionStatus.RUNNING),
				),
			)
			.returning(workflowFailureColumns());
	});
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
		dispatches.track(
			processWorkflowExecution(execution).catch((error) => {
				logger.error("Unexpected error processing workflow", {
					executionId: execution.id,
					error: error instanceof Error ? error.message : String(error),
				});
			}),
		);
	}
}

// Every stage runs against the same database, so a single outage used to
// produce one alert per stage per second. Stages stay independently isolated —
// a logic bug in one must not stop the others from running — but their failures
// are collected into a single error for the cycle, and once the database itself
// is unreachable the remaining stages are skipped instead of each burning a
// connection-acquire timeout.
const POLL_STAGES: {
	name: string;
	run: (options: PollingOptions) => Promise<void>;
}[] = [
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

async function pollWorkflowExecutions(options: PollingOptions): Promise<void> {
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
			await stage.run(options);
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

/**
 * Deals with the invocations still in flight when the wait for them ends. With
 * `otherBrokers` they are left as they are, because the handler may go on
 * running the step: the next broker accepts its result and recovers the
 * execution later, or fails it once the step is past its time limit. Without,
 * they are handed back at once and their steps start again.
 */
export async function releaseWorkflowExecutions({
	otherBrokers = false,
}: PollingOptions = {}): Promise<void> {
	if (inFlightExecutions.size === 0) {
		return;
	}
	if (otherBrokers) {
		logger.warn("Leaving running workflow executions to the next broker", {
			executionCount: inFlightExecutions.size,
		});
		// The next broker does not see it when one of these calls is cut off.
		await Promise.all(
			[...inFlightExecutions].map(([executionId, dispatchedAt]) =>
				noteOnRunningSteps(executionId, dispatchedAt, STEP_UNWATCHED),
			),
		);
		return;
	}

	logger.info("Returning in-flight workflow executions to pending", {
		executionCount: inFlightExecutions.size,
	});
	await Promise.all(
		[...inFlightExecutions].map(async ([executionId, dispatchedAt]) => {
			try {
				await returnToPending(executionId, dispatchedAt);
			} catch (error) {
				logger.error("Failed to return in-flight execution to pending", {
					executionId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}),
	);
}

/**
 * The returned function stops claiming at once and resolves when the running
 * invocations have ended. It sets no limit: the caller stops waiting when its
 * time is up and calls {@link releaseWorkflowExecutions} for what is left.
 */
export function startWorkflowPolling(
	options: PollingOptions = {},
): () => Promise<void> {
	const loop = startPollingLoop({
		name: "workflow-executions",
		intervalMs: WORKFLOW_POLL_INTERVAL,
		poll: () =>
			runBackgroundTask(
				{ serviceName: "ploy-broker", action: "poll-workflows" },
				() =>
					measureBrokerPoll("workflow_poll", () =>
						pollWorkflowExecutions(options),
					),
			),
	});

	return async () => {
		isShuttingDown = true;
		await loop.stop();
		logger.info("Workflow polling stopped, waiting for in-flight executions", {
			inFlightCount: inFlightExecutions.size,
		});
		await dispatches.settled();
	};
}
