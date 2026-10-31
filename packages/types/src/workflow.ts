/**
 * Workflow Types
 * These types provide a Ploy-compatible interface for workflow operations.
 */

/**
 * Possible statuses of a workflow execution.
 */
export type WorkflowExecutionStatus =
	| "pending"
	| "running"
	| "completed"
	| "failed"
	| "cancelled";

/**
 * Represents the state of a workflow execution.
 */
export interface WorkflowExecution {
	/**
	 * The unique identifier of the workflow execution.
	 */
	id: string;

	/**
	 * The current status of the workflow.
	 */
	status: WorkflowExecutionStatus;

	/**
	 * The input data provided when the workflow was triggered.
	 */
	input?: unknown;

	/**
	 * The output data produced by the workflow (if completed).
	 */
	output?: unknown;

	/**
	 * Error message if the workflow failed.
	 */
	errorMessage?: string;

	/**
	 * ISO timestamp when the workflow started running.
	 */
	startedAt?: string;

	/**
	 * ISO timestamp when the workflow completed (success or failure).
	 */
	completedAt?: string;
}

/**
 * Result of triggering a workflow.
 */
export interface WorkflowTriggerResult {
	/**
	 * The unique identifier of the created workflow execution.
	 */
	executionId: string;
}

/**
 * Workflow binding interface for triggering and managing workflows.
 */
export interface WorkflowBinding {
	/**
	 * Trigger a new workflow execution.
	 * @param input - Optional input data for the workflow.
	 * @returns A promise resolving to the trigger result with execution ID.
	 */
	trigger: (input?: unknown) => Promise<WorkflowTriggerResult>;

	/**
	 * Get the current state of a workflow execution.
	 * @param id - The execution ID to look up.
	 * @returns A promise resolving to the workflow execution state.
	 */
	getExecution: (id: string) => Promise<WorkflowExecution>;

	/**
	 * Cancel a running workflow execution.
	 * @param id - The execution ID to cancel.
	 * @returns A promise that resolves when the workflow is cancelled.
	 */
	cancel: (id: string) => Promise<void>;
}

/**
 * Options for running a workflow step.
 */
export interface WorkflowStepOptions {
	/**
	 * Number of callback retries after failure. Use false (or 0) for non-idempotent side effects.
	 * Completion acknowledgement retries never rerun a successful callback.
	 * This does not guarantee exactly-once effects across process crashes or replay.
	 */
	retries?: number | false;

	/**
	 * Optional serializable input snapshot to persist for this step.
	 */
	input?: unknown;
}

/**
 * Step interface for defining workflow steps.
 */
export interface WorkflowStep {
	/**
	 * Run a named step in the workflow.
	 * @param name - The unique name of the step within this workflow.
	 * @param fn - The function to execute for this step.
	 * @param opts - Optional step configuration.
	 * @returns A promise resolving to the step's return value.
	 */
	run: <T>(
		name: string,
		fn: () => T | Promise<T>,
		opts?: WorkflowStepOptions,
	) => Promise<T>;

	/**
	 * Persist a wake-up deadline and suspend when supported by the dispatcher.
	 * Replay reuses the deadline and skips elapsed completed sleeps. Legacy
	 * non-suspendable callers use a process-local timer without host-failure durability.
	 * @param ms - The duration to sleep in milliseconds.
	 * @returns A promise that resolves after the specified duration.
	 */
	sleep: (ms: number) => Promise<void>;
}

/**
 * Context provided to workflow handler functions.
 */
export interface WorkflowContext<TEnv = unknown, TInput = unknown> {
	/**
	 * The input data provided when the workflow was triggered.
	 */
	input: TInput;

	/**
	 * The environment bindings available to the workflow.
	 */
	env: TEnv;

	/**
	 * The step interface for defining workflow steps.
	 */
	step: WorkflowStep;
}

/**
 * A workflow handler function.
 */
export type WorkflowHandler<
	TEnv = unknown,
	TInput = unknown,
	TOutput = unknown,
> = (ctx: WorkflowContext<TEnv, TInput>) => Promise<TOutput>;

/**
 * A workflow handler with an optional onError callback.
 * Use this form to attach error handling logic that runs when the
 * workflow execution fails (after the handler throws, before the
 * execution is marked as failed).
 */
export interface WorkflowHandlerConfig<
	TEnv = unknown,
	TInput = unknown,
	TOutput = unknown,
> {
	handler: WorkflowHandler<TEnv, TInput, TOutput>;
	/**
	 * Called when the workflow handler throws an unhandled error.
	 * Runs before the execution is marked as failed in the broker.
	 * The error is always re-thrown after this callback.
	 */
	onError?: (error: Error, ctx: WorkflowContext<TEnv, TInput>) => Promise<void>;
}
