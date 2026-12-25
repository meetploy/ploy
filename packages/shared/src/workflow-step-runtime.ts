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

/**
 * Header the broker sets on a dispatch to identify it. The runtime sends it back
 * with every step and outcome call, and the broker refuses those of a dispatch
 * that another one has replaced. Calls without it are always accepted.
 */
export const WORKFLOW_DISPATCH_HEADER = "X-Ploy-Workflow-Dispatch";

export interface WorkflowRuntimeResponse {
	ok: boolean;
	status?: number;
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
	retries?: number | false;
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
		acknowledgementError: Error | null;
	}

	const currentFailure = (
		state: InvocationState,
		includeSuspension = false,
	): Error | null =>
		state.acknowledgementError ?? (includeSuspension ? state.suspension : null);
	class WorkflowAcknowledgementError extends Error {
		public constructor(path: string, cause: unknown) {
			super("Workflow acknowledgement failed: " + path, { cause });
			this.name = "WorkflowAcknowledgementError";
		}
	}
	// The dispatch was replaced: a later one runs the execution, so this
	// invocation has nothing left to do or to report. It has the name of a
	// suspension, because user code and SDKs already let that pass.
	class WorkflowReplacedError extends Error {
		public constructor() {
			super("Workflow dispatch replaced by a later one");
			this.name = "WorkflowSuspension";
		}
	}
	// The status alone does not tell: the broker's refusal of a replaced dispatch
	// (apps/broker/src/routes/workflow.ts) is the one conflict with this text.
	const isReplaced = (status: number | undefined, text: string): boolean => {
		if (status !== 409) {
			return false;
		}
		try {
			const body = JSON.parse(text) as { error?: unknown } | null;
			return body?.error === "Replaced by a later dispatch";
		} catch {
			return false;
		}
	};
	const acknowledge = async (
		path: string,
		payload: unknown,
	): Promise<WorkflowRuntimeResponse> => {
		let body: string;
		try {
			body = JSON.stringify(payload);
		} catch (error) {
			throw new WorkflowAcknowledgementError(path, error);
		}
		const repeatable = [
			"step/complete",
			"step/fail",
			"complete",
			"fail",
		].includes(path);
		for (let attempt = 0; ; attempt++) {
			let retryable = true;
			try {
				const response = await options.post(path, body);
				const status = response.status ?? (response.ok ? 200 : undefined);
				retryable =
					status === undefined ||
					status === 408 ||
					status === 429 ||
					status >= 500;
				if (!response.ok) {
					const text = await response.text();
					if (isReplaced(status, text)) {
						throw new WorkflowReplacedError();
					}
					const detail =
						text.length > 8192 ? text.slice(0, 8192) + " [truncated]" : text;
					throw new Error(
						(status === undefined ? "HTTP failure" : "HTTP " + String(status)) +
							(detail ? ": " + detail : ""),
					);
				}
				retryable = true;
				const result = (await response.json()) as {
					success?: boolean;
					alreadyCompleted?: boolean;
				} | null;
				if (
					!result ||
					typeof result !== "object" ||
					result.success === false ||
					(result.success !== true &&
						!(
							path === "step/start" &&
							typeof result.alreadyCompleted === "boolean"
						))
				) {
					retryable = false;
					const text = JSON.stringify(result);
					throw new Error(
						"Acknowledgement rejected: " +
							(text && text.length > 8192
								? text.slice(0, 8192) + " [truncated]"
								: text),
					);
				}
				return {
					ok: true,
					status,
					json: async () => result,
					text: async () => JSON.stringify(result),
				};
			} catch (error) {
				if (error instanceof WorkflowReplacedError) {
					throw error;
				}
				if (!repeatable || !retryable || attempt >= 2) {
					throw new WorkflowAcknowledgementError(path, error);
				}
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 100 * 2 ** attempt);
				});
			}
		}
	};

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

	const startStepRequest = async (body: Record<string, unknown>) => {
		const response = await acknowledge("step/start", body);
		if (!response.ok) {
			throw new Error(`Failed to start step: ${await response.text()}`);
		}
		return (await response.json()) as {
			alreadyCompleted?: boolean;
			output?: unknown;
		};
	};

	// Uncertain completion is an acknowledgement error, never a callback failure.
	const completeStepRequest = async (body: Record<string, unknown>) => {
		const response = await acknowledge("step/complete", body);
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
		const guardAcknowledgement = async <T>(
			fn: () => Promise<T>,
		): Promise<T> => {
			try {
				return await fn();
			} catch (error) {
				state.acknowledgementError =
					error instanceof Error ? error : new Error(String(error));
				throw error;
			}
		};
		const post = (path: string, body: unknown) =>
			guardAcknowledgement(() => acknowledge(path, body));
		const startStep = (body: Record<string, unknown>) =>
			guardAcknowledgement(() => startStepRequest(body));
		const completeStep = (body: Record<string, unknown>) =>
			guardAcknowledgement(() => completeStepRequest(body));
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
				if (state.acknowledgementError) {
					throw state.acknowledgementError;
				}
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
				const maxRetries =
					options?.retries === false ? 0 : (options?.retries ?? defaultRetries);
				if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) {
					throw new Error(
						"Step retries must be a non-negative safe integer or false",
					);
				}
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
						const interruption = currentFailure(state, true);
						if (interruption) {
							throw interruption;
						}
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
				if (state.acknowledgementError) {
					throw state.acknowledgementError;
				}
				if (
					!Number.isFinite(durationMs) ||
					durationMs < 0 ||
					(!suspendable && durationMs > 2147483647) ||
					(suspendable && Date.now() + durationMs > 8640000000000000)
				) {
					throw new Error(
						"Sleep duration must be finite, non-negative, and within the supported timer/deadline range",
					);
				}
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
			const state: InvocationState = {
				ranStep: false,
				suspension: null,
				acknowledgementError: null,
			};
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
			// Ends the invocation with an error, or quietly if it was replaced.
			// `resumeAt` is a time, as null asks the dispatcher to go on at once.
			const stop = (error: unknown) => {
				if (error instanceof WorkflowReplacedError) {
					return { [suspendedMarker]: true, resumeAt: Date.now() };
				}
				throw error;
			};
			let output: unknown;
			try {
				output = await workflowFn(context);
				if (state.acknowledgementError) {
					throw state.acknowledgementError;
				}
				if (state.suspension) {
					return suspended(state.suspension);
				}
			} catch (error) {
				if (state.acknowledgementError) {
					return stop(state.acknowledgementError);
				}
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
				const acknowledgementFailure = currentFailure(state);
				if (acknowledgementFailure) {
					return stop(acknowledgementFailure);
				}
				try {
					await acknowledge("fail", {
						executionId,
						error: formatError(error),
					});
				} catch (refusal) {
					return stop(refusal);
				}
				throw error;
			}
			try {
				await acknowledge("complete", { executionId, output });
			} catch (error) {
				return stop(error);
			}
			return output;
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
