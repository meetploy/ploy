// Workflow Runtime Module - Gets bundled with user workers
// This code runs inside the worker context and has access to fetch()

// Timeout for workflow management API calls (trigger, status, cancel) in ms
const WORKFLOW_API_TIMEOUT_MS = 10_000;
// Timeout for step-level API calls (start, complete, fail, workflow complete/fail) in ms
const WORKFLOW_STEP_API_TIMEOUT_MS = 15_000;

export interface WorkflowTriggerResult {
	success: boolean;
	executionId?: string;
	error?: string;
}

export interface WorkflowStatusResult {
	success: boolean;
	execution?: {
		id: string;
		workflowName: string;
		status: string;
		input: unknown;
		output: unknown;
		error: string | null;
		startedAt: string | null;
		completedAt: string | null;
		steps: Array<{
			stepName: string;
			stepIndex: number;
			status: string;
			output: unknown;
			error: string | null;
			durationMs: number | null;
			attempt?: number | null;
			maxRetries?: number | null;
			retryAttempts?: Array<{
				attempt: number;
				errorMessage: string;
				durationMs?: number | null;
			}>;
		}>;
	};
	error?: string;
}

export interface WorkflowCancelResult {
	success: boolean;
	error?: string;
}

// Step context for workflow execution
export interface WorkflowStepContext {
	run: <T>(
		stepName: string,
		fn: () => T | Promise<T>,
		options?: { retries?: number; input?: unknown },
	) => Promise<T>;
	sleep: (durationMs: number) => Promise<void>;
}

// Full workflow context passed to workflow functions
export interface WorkflowContext<TInput = unknown, TEnv = unknown> {
	input: TInput;
	env: TEnv;
	step: WorkflowStepContext;
}

// Workflow definition type
export type WorkflowFunction<
	TInput = unknown,
	TOutput = unknown,
	TEnv = unknown,
> = (context: WorkflowContext<TInput, TEnv>) => Promise<TOutput>;

// Workflow binding interface (what users get in env)
export interface Workflow<TInput = unknown> {
	trigger: (input: TInput) => Promise<WorkflowTriggerResult>;
	status: (executionId: string) => Promise<WorkflowStatusResult>;
	cancel: (executionId: string) => Promise<WorkflowCancelResult>;
}

export function initializeWorkflow<TInput = unknown>(
	workflowId: string,
	workflowName: string,
	organizationId: string,
	sourceProjectId: string | undefined,
	serviceUrl: string,
): Workflow<TInput> {
	return {
		async trigger(input: TInput): Promise<WorkflowTriggerResult> {
			const response = await fetch(`${serviceUrl}/workflow/trigger`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					workflowId,
					organizationId,
					sourceProjectId,
					workflowName,
					input,
				}),
				signal: AbortSignal.timeout(WORKFLOW_API_TIMEOUT_MS),
			});

			if (!response.ok) {
				const errorText = await response.text();
				return {
					success: false,
					error: `Workflow trigger failed: ${errorText}`,
				};
			}

			return (await response.json()) as WorkflowTriggerResult;
		},

		async status(executionId: string): Promise<WorkflowStatusResult> {
			const response = await fetch(`${serviceUrl}/workflow/status`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ executionId }),
				signal: AbortSignal.timeout(WORKFLOW_API_TIMEOUT_MS),
			});

			if (!response.ok) {
				const errorText = await response.text();
				return {
					success: false,
					error: `Workflow status failed: ${errorText}`,
				};
			}

			return (await response.json()) as WorkflowStatusResult;
		},

		async cancel(executionId: string): Promise<WorkflowCancelResult> {
			const response = await fetch(`${serviceUrl}/workflow/cancel`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ executionId }),
				signal: AbortSignal.timeout(WORKFLOW_API_TIMEOUT_MS),
			});

			if (!response.ok) {
				const errorText = await response.text();
				return {
					success: false,
					error: `Workflow cancel failed: ${errorText}`,
				};
			}

			return (await response.json()) as WorkflowCancelResult;
		},
	};
}

// Create step context for workflow execution (used internally when running workflows)
export function createStepContext(
	executionId: string,
	serviceUrl: string,
): WorkflowStepContext {
	let stepIndex = 0;

	return {
		async run<T>(
			stepName: string,
			fn: () => T | Promise<T>,
			options?: { retries?: number; input?: unknown },
		): Promise<T> {
			const currentStepIndex = stepIndex++;
			const maxRetries = options?.retries ?? 0;

			// Start the step
			const startResponse = await fetch(`${serviceUrl}/workflow/step/start`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					executionId,
					stepName,
					stepIndex: currentStepIndex,
					input: options?.input,
				}),
				signal: AbortSignal.timeout(WORKFLOW_STEP_API_TIMEOUT_MS),
			});

			if (!startResponse.ok) {
				const errorText = await startResponse.text();
				throw new Error(`Failed to start step: ${errorText}`);
			}

			const startResult = (await startResponse.json()) as {
				alreadyCompleted?: boolean;
				output?: T;
			};

			// If step already completed (idempotency), return cached result
			if (startResult.alreadyCompleted) {
				return startResult.output as T;
			}

			// Execute the step function
			const startTime = Date.now();
			let lastError: Error | null = null;

			for (let attempt = 0; attempt <= maxRetries; attempt++) {
				try {
					const result = await fn();
					const durationMs = Date.now() - startTime;

					// Complete the step
					await fetch(`${serviceUrl}/workflow/step/complete`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							executionId,
							stepName,
							input: options?.input,
							output: result,
							durationMs,
							attempt: attempt + 1,
							maxRetries,
						}),
						signal: AbortSignal.timeout(WORKFLOW_STEP_API_TIMEOUT_MS),
					});

					return result;
				} catch (error) {
					lastError = error instanceof Error ? error : new Error(String(error));
					if (attempt < maxRetries) {
						const durationMs = Date.now() - startTime;
						const retryResponse = await fetch(
							`${serviceUrl}/workflow/step/retry`,
							{
								method: "POST",
								headers: { "Content-Type": "application/json" },
								body: JSON.stringify({
									executionId,
									stepName,
									input: options?.input,
									error: formatErrorForStorage(lastError),
									durationMs,
									attempt: attempt + 1,
									maxRetries,
								}),
								signal: AbortSignal.timeout(WORKFLOW_STEP_API_TIMEOUT_MS),
							},
						);

						if (!retryResponse.ok) {
							const errorText = await retryResponse.text();
							throw new Error(`Failed to record step retry: ${errorText}`);
						}

						// Wait before retry with exponential backoff
						await new Promise((resolve) => {
							setTimeout(resolve, Math.min(1000 * Math.pow(2, attempt), 30000));
						});
					}
				}
			}

			// All retries exhausted - fail the step
			const durationMs = Date.now() - startTime;
			await fetch(`${serviceUrl}/workflow/step/fail`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					executionId,
					stepName,
					input: options?.input,
					error: formatErrorForStorage(
						lastError ?? new Error("Step execution failed"),
					),
					durationMs,
				}),
				signal: AbortSignal.timeout(WORKFLOW_STEP_API_TIMEOUT_MS),
			});

			throw lastError ?? new Error("Step execution failed");
		},

		async sleep(durationMs: number): Promise<void> {
			const stepName = `__sleep_${String(stepIndex++)}`;

			// Note: In a real durable execution engine, sleep would persist
			// and resume. For now, we just track it and actually wait.
			// A production implementation would need to checkpoint and resume.

			await fetch(`${serviceUrl}/workflow/step/start`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					executionId,
					stepName,
					stepIndex: stepIndex - 1,
					input: { sleptMs: durationMs },
				}),
				signal: AbortSignal.timeout(WORKFLOW_STEP_API_TIMEOUT_MS),
			});

			// Actually sleep
			await new Promise((resolve) => {
				setTimeout(resolve, durationMs);
			});

			await fetch(`${serviceUrl}/workflow/step/complete`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					executionId,
					stepName,
					input: { sleptMs: durationMs },
					output: { sleptMs: durationMs },
					durationMs,
					attempt: 1,
					maxRetries: 0,
				}),
				signal: AbortSignal.timeout(WORKFLOW_STEP_API_TIMEOUT_MS),
			});
		},
	};
}

const MAX_ERROR_CAUSE_DEPTH = 10;

// Formats an error with full stack trace and cause chain for storage
function formatErrorForStorage(error: unknown): string {
	if (!(error instanceof Error)) {
		return String(error);
	}

	let result = error.stack ?? `${error.name}: ${error.message}`;

	let cause: unknown = error.cause;
	const seen = new Set<unknown>();
	let depth = 0;

	while (
		cause !== null &&
		cause !== undefined &&
		depth < MAX_ERROR_CAUSE_DEPTH
	) {
		if (seen.has(cause)) {
			result += `\n\nCaused by: [cycle detected in error causes]`;
			break;
		}
		seen.add(cause);

		if (cause instanceof Error) {
			result += `\n\nCaused by: ${cause.stack ?? `${cause.name}: ${cause.message}`}`;
			cause = cause.cause;
		} else {
			result += `\n\nCaused by: ${typeof cause === "string" ? cause : JSON.stringify(cause)}`;
			break;
		}
		depth++;
	}

	if (cause !== null && cause !== undefined && depth >= MAX_ERROR_CAUSE_DEPTH) {
		result += `\n\nCaused by: [additional error causes truncated]`;
	}

	return result;
}

// Execute a workflow with the given execution ID
export async function executeWorkflow<TInput, TOutput, TEnv>(
	executionId: string,
	workflowFn: WorkflowFunction<TInput, TOutput, TEnv>,
	input: TInput,
	env: TEnv,
	serviceUrl: string,
	onError?: (error: Error, ctx: WorkflowContext<TInput, TEnv>) => Promise<void>,
): Promise<TOutput> {
	const step = createStepContext(executionId, serviceUrl);
	const context: WorkflowContext<TInput, TEnv> = { input, env, step };

	try {
		const output = await workflowFn(context);

		// Complete the workflow
		await fetch(`${serviceUrl}/workflow/complete`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ executionId, output }),
			signal: AbortSignal.timeout(WORKFLOW_STEP_API_TIMEOUT_MS),
		});

		return output;
	} catch (error) {
		// Call onError hook before marking as failed
		if (onError) {
			try {
				const err = error instanceof Error ? error : new Error(String(error));
				await onError(err, context);
			} catch (hookErr) {
				// eslint-disable-next-line no-console
				console.error("[workflow] onError hook threw:", hookErr);
			}
		}

		// Fail the workflow
		await fetch(`${serviceUrl}/workflow/fail`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				executionId,
				error: formatErrorForStorage(error),
			}),
			signal: AbortSignal.timeout(WORKFLOW_STEP_API_TIMEOUT_MS),
		});

		throw error;
	}
}
