/**
 * The workflow step runtime shared by every place a workflow runs: the
 * production handler, the local emulator and the Next.js dev handler.
 *
 * When the dispatcher sends `suspendable`, an invocation runs at most one new
 * step: completed steps are answered from `completedSteps` (or the broker's
 * step/start), and the step after a freshly run one suspends the invocation.
 * `step.sleep()` records `{ sleptMs, resumeAt }` as its output and suspends,
 * so no invocation waits on a timer. Code outside steps runs again on every
 * replay. A dispatcher that does not send `suspendable` gets the whole
 * workflow run in one invocation.
 *
 * The handler and emulator embed formatErrorForStorage and
 * createWorkflowRuntime as source text via Function.prototype.toString(), so
 * each must stay self-contained: no imports and no references to module
 * scope, which a bundler may rename. The Next.js package cannot depend on this
 * package at runtime, so its build copies this file to
 * packages/nextjs/src/workflow-step-runtime.ts.
 */

/**
 * Header the emulator sets on a dispatch that may stop after one step. A
 * runtime that sees it answers `{ success: true, suspended: true, resumeAt }`
 * when the invocation suspends.
 */
export const WORKFLOW_SUSPENDABLE_HEADER = "X-Ploy-Workflow-Suspendable";

export interface WorkflowRuntimeResponse {
	ok: boolean;
	json: () => Promise<unknown>;
	text: () => Promise<string>;
}

export interface WorkflowLogContext {
	workflowExecutionId: string;
	stepName: string;
	stepIndex: number;
	attempt: number;
	maxRetries: number;
}

export interface WorkflowRuntimeOptions {
	/** POSTs a JSON body to the broker's workflow route, e.g. "step/start". */
	post: (path: string, body: string) => Promise<WorkflowRuntimeResponse>;
	/** Formats errors for storage, normally formatErrorForStorage. */
	formatError: (error: unknown) => string;
	/**
	 * Runs `fn` with the step's log context. When set, step lifecycle events
	 * are logged as well.
	 */
	withLogContext?: <T>(context: WorkflowLogContext, fn: () => T) => T;
}

export interface WorkflowResume {
	suspendable?: boolean;
	completedSteps?: Record<string, unknown> | null;
}

export interface WorkflowStepOptions {
	retries?: number;
	input?: unknown;
}

export interface WorkflowRuntimeStep {
	run: <T>(
		stepName: string,
		fn: () => T | Promise<T>,
		options?: WorkflowStepOptions,
	) => Promise<T>;
	sleep: (durationMs: number) => Promise<void>;
}

export interface WorkflowRuntimeContext<TInput, TEnv> {
	input: TInput;
	env: TEnv;
	step: WorkflowRuntimeStep;
}

export interface WorkflowSuspended {
	resumeAt: number | null;
}

export interface WorkflowRuntime {
	/**
	 * Runs the workflow, or its next step when suspendable. Resolves with the
	 * workflow's output, or with a value `isSuspended` recognizes when the
	 * invocation stopped after a step.
	 */
	executeWorkflow: <TInput, TEnv>(
		executionId: string,
		workflowFn: (context: WorkflowRuntimeContext<TInput, TEnv>) => unknown,
		input: TInput,
		env: TEnv,
		defaultRetries?: number,
		onError?: (
			error: Error,
			context: WorkflowRuntimeContext<TInput, TEnv>,
		) => unknown,
		resume?: WorkflowResume | null,
	) => Promise<unknown>;
	isSuspended: (value: unknown) => value is WorkflowSuspended;
}

export function formatErrorForStorage(error: unknown): string {
	const maxCauseDepth = 10;
	if (!(error instanceof Error)) {
		return String(error);
	}
	let result = error.stack ?? `${error.name}: ${error.message}`;
	let cause: unknown = error.cause;
	const seen = new Set<unknown>();
	let depth = 0;
	while (cause !== null && cause !== undefined && depth < maxCauseDepth) {
		if (seen.has(cause)) {
			result += "\n\nCaused by: [cycle detected in error causes]";
			break;
		}
		seen.add(cause);
		if (cause instanceof Error) {
			result += `\n\nCaused by: ${cause.stack ?? `${cause.name}: ${cause.message}`}`;
			cause = cause.cause;
		} else {
			result += `\n\nCaused by: ${String(cause)}`;
			break;
		}
		depth++;
	}
	if (cause !== null && cause !== undefined && depth >= maxCauseDepth) {
		result += "\n\nCaused by: [additional error causes truncated]";
	}
	return result;
}

export function createWorkflowRuntime(
	options: WorkflowRuntimeOptions,
): WorkflowRuntime {
	const suspendedMarker = Symbol.for("ploy.workflow.suspended");
	const { formatError, withLogContext } = options;

	interface Suspension extends Error {
		resumeAt: number | null;
	}
	interface InvocationState {
		ranStep: boolean;
		suspension: Suspension | null;
	}

	const post = (path: string, payload: unknown) =>
		options.post(path, JSON.stringify(payload));

	const inLogContext = <T>(context: WorkflowLogContext, fn: () => T): T =>
		withLogContext ? withLogContext(context, fn) : fn();

	const log = (
		level: "info" | "warn" | "error",
		message: string,
		context: WorkflowLogContext,
		payload: Record<string, unknown>,
	) => {
		if (!withLogContext) {
			return;
		}
		withLogContext(context, () => {
			// eslint-disable-next-line no-console
			console[level](message, payload);
		});
	};

	const startStep = async (body: Record<string, unknown>) => {
		const response = await post("step/start", body);
		if (!response.ok) {
			throw new Error(`Failed to start step: ${await response.text()}`);
		}
		return (await response.json()) as {
			alreadyCompleted?: boolean;
			output?: unknown;
		};
	};

	// A result the broker did not save would make every replay run the step
	// again, so failing to save it fails the workflow.
	const completeStep = async (body: Record<string, unknown>) => {
		const response = await post("step/complete", body);
		if (!response.ok) {
			throw new Error(`Failed to save step result: ${await response.text()}`);
		}
	};

	// End time of a recorded sleep that has not elapsed yet.
	const pendingSleep = (output: unknown): number | null => {
		const resumeAt =
			output && typeof output === "object"
				? (output as { resumeAt?: unknown }).resumeAt
				: undefined;
		return typeof resumeAt === "number" && resumeAt > Date.now()
			? resumeAt
			: null;
	};

	const createStepContext = (
		executionId: string,
		defaultRetries: number,
		resume: WorkflowResume | null | undefined,
		state: InvocationState,
	): WorkflowRuntimeStep => {
		const suspendable = resume?.suspendable === true;
		const completedSteps =
			resume?.completedSteps && typeof resume.completedSteps === "object"
				? resume.completedSteps
				: null;
		const cachedStep = (stepName: string) =>
			completedSteps &&
			Object.prototype.hasOwnProperty.call(completedSteps, stepName)
				? { output: completedSteps[stepName] }
				: null;
		// User code that catches the suspension cannot run further steps: every
		// later step throws it again.
		const suspend = (resumeAt: number | null): never => {
			if (!state.suspension) {
				const suspension = new Error("Workflow suspended") as Suspension;
				suspension.name = "WorkflowSuspension";
				suspension.resumeAt = resumeAt;
				state.suspension = suspension;
			}
			throw state.suspension;
		};
		let stepIndex = 0;

		return {
			async run<T>(
				stepName: string,
				fn: () => T | Promise<T>,
				options?: WorkflowStepOptions,
			): Promise<T> {
				const currentStepIndex = stepIndex++;
				if (state.suspension) {
					throw state.suspension;
				}
				const cached = cachedStep(stepName);
				if (cached) {
					return cached.output as T;
				}
				if (suspendable && state.ranStep) {
					suspend(null);
				}
				const maxRetries = options?.retries ?? defaultRetries;
				const logContext = (attempt: number): WorkflowLogContext => ({
					workflowExecutionId: executionId,
					stepName,
					stepIndex: currentStepIndex,
					attempt,
					maxRetries,
				});
				const startResult = await startStep({
					executionId,
					stepName,
					stepIndex: currentStepIndex,
					input: options?.input,
				});
				if (startResult.alreadyCompleted) {
					log("info", "Workflow step reused cached result", logContext(0), {
						stepName,
						stepIndex: currentStepIndex,
					});
					return startResult.output as T;
				}
				log("info", "Workflow step started", logContext(1), {
					stepName,
					stepIndex: currentStepIndex,
					maxRetries,
				});
				const startTime = Date.now();
				let lastError: Error | null = null;
				for (let attempt = 0; attempt <= maxRetries; attempt++) {
					let result: T;
					try {
						result = await inLogContext(logContext(attempt + 1), () => fn());
					} catch (error) {
						lastError =
							error instanceof Error ? error : new Error(String(error));
						if (attempt < maxRetries) {
							const durationMs = Date.now() - startTime;
							const retryResponse = await post("step/retry", {
								executionId,
								stepName,
								input: options?.input,
								error: formatError(lastError),
								durationMs,
								attempt: attempt + 1,
								maxRetries,
							});
							if (!retryResponse.ok) {
								throw new Error(
									`Failed to record step retry: ${await retryResponse.text()}`,
								);
							}
							log(
								"warn",
								"Workflow step retry scheduled",
								logContext(attempt + 1),
								{
									stepName,
									stepIndex: currentStepIndex,
									error: formatError(lastError),
									durationMs,
									attempt: attempt + 1,
									maxRetries,
								},
							);
							await new Promise((resolve) =>
								setTimeout(
									resolve,
									Math.min(1000 * Math.pow(2, attempt), 30000),
								),
							);
						}
						continue;
					}
					const durationMs = Date.now() - startTime;
					await completeStep({
						executionId,
						stepName,
						input: options?.input,
						output: result,
						durationMs,
						attempt: attempt + 1,
						maxRetries,
					});
					state.ranStep = true;
					log("info", "Workflow step finished", logContext(attempt + 1), {
						stepName,
						stepIndex: currentStepIndex,
						durationMs,
						attempt: attempt + 1,
						maxRetries,
					});
					return result;
				}
				const failure = lastError ?? new Error("Step execution failed");
				const durationMs = Date.now() - startTime;
				await post("step/fail", {
					executionId,
					stepName,
					input: options?.input,
					error: formatError(failure),
					durationMs,
					attempt: maxRetries + 1,
					maxRetries,
				});
				log("error", "Workflow step failed", logContext(maxRetries + 1), {
					stepName,
					stepIndex: currentStepIndex,
					error: formatError(failure),
					durationMs,
					attempt: maxRetries + 1,
					maxRetries,
				});
				throw failure;
			},

			async sleep(durationMs: number): Promise<void> {
				const sleepStepIndex = stepIndex++;
				const stepName = `__sleep_${String(sleepStepIndex)}`;
				if (state.suspension) {
					throw state.suspension;
				}
				const input = { sleptMs: durationMs };
				if (suspendable) {
					// A durable sleep records when it ends and suspends; the
					// dispatcher runs the execution again at that time.
					const cached = cachedStep(stepName);
					if (cached) {
						const resumeAt = pendingSleep(cached.output);
						if (resumeAt !== null) {
							suspend(resumeAt);
						}
						return;
					}
					const startResult = await startStep({
						executionId,
						stepName,
						stepIndex: sleepStepIndex,
						input,
					});
					if (startResult.alreadyCompleted) {
						const resumeAt = pendingSleep(startResult.output);
						if (resumeAt !== null) {
							suspend(resumeAt);
						}
						return;
					}
					const resumeAt = Date.now() + durationMs;
					await completeStep({
						executionId,
						stepName,
						input,
						output: { sleptMs: durationMs, resumeAt },
						durationMs: 0,
						attempt: 1,
						maxRetries: 0,
					});
					suspend(resumeAt);
				}
				const logContext: WorkflowLogContext = {
					workflowExecutionId: executionId,
					stepName,
					stepIndex: sleepStepIndex,
					attempt: 1,
					maxRetries: 0,
				};
				const startResult = await startStep({
					executionId,
					stepName,
					stepIndex: sleepStepIndex,
					input,
				});
				if (startResult.alreadyCompleted) {
					return;
				}
				log("info", "Workflow step started", logContext, {
					stepName,
					stepIndex: sleepStepIndex,
					maxRetries: 0,
				});
				await inLogContext(
					logContext,
					() => new Promise((resolve) => setTimeout(resolve, durationMs)),
				);
				await post("step/complete", {
					executionId,
					stepName,
					input,
					output: input,
					durationMs,
					attempt: 1,
					maxRetries: 0,
				});
				log("info", "Workflow step finished", logContext, {
					stepName,
					stepIndex: sleepStepIndex,
					durationMs,
					attempt: 1,
					maxRetries: 0,
				});
			},
		};
	};

	return {
		async executeWorkflow<TInput, TEnv>(
			executionId: string,
			workflowFn: (context: WorkflowRuntimeContext<TInput, TEnv>) => unknown,
			input: TInput,
			env: TEnv,
			defaultRetries = 3,
			onError?: (
				error: Error,
				context: WorkflowRuntimeContext<TInput, TEnv>,
			) => unknown,
			resume?: WorkflowResume | null,
		): Promise<unknown> {
			const state: InvocationState = { ranStep: false, suspension: null };
			const step = createStepContext(
				executionId,
				defaultRetries,
				resume,
				state,
			);
			const context: WorkflowRuntimeContext<TInput, TEnv> = {
				input,
				env,
				step,
			};
			const suspended = (suspension: Suspension) => ({
				[suspendedMarker]: true,
				resumeAt: suspension.resumeAt,
			});
			try {
				const output = await workflowFn(context);
				if (state.suspension) {
					return suspended(state.suspension);
				}
				await post("complete", { executionId, output });
				return output;
			} catch (error) {
				if (state.suspension) {
					return suspended(state.suspension);
				}
				if (onError) {
					try {
						await onError(
							error instanceof Error ? error : new Error(String(error)),
							context,
						);
					} catch (hookError) {
						// eslint-disable-next-line no-console
						console.error("[workflow] onError hook threw:", hookError);
					}
				}
				await post("fail", {
					executionId,
					error: formatError(error),
				});
				throw error;
			}
		},

		isSuspended(value: unknown): value is WorkflowSuspended {
			return (
				typeof value === "object" &&
				value !== null &&
				(value as Record<symbol, unknown>)[suspendedMarker] === true
			);
		},
	};
}
