import { SERVICE_UNAVAILABLE_RUNTIME_CODE } from "@meetploy/shared";

// Shared JS snippet for formatErrorForStorage - injected into both the workflow
// runtime module and the generated worker wrapper to avoid duplication.
export const FORMAT_ERROR_JS = `
var MAX_ERROR_CAUSE_DEPTH = 10;
function formatErrorForStorage(error) {
	if (!(error instanceof Error)) return String(error);
	var result = error.stack || (error.name + ": " + error.message);
	var cause = error.cause;
	var seen = new Set();
	var depth = 0;
	while (cause != null && depth < MAX_ERROR_CAUSE_DEPTH) {
		if (seen.has(cause)) {
			result += "\\n\\nCaused by: [cycle detected in error causes]";
			break;
		}
		seen.add(cause);
		if (cause instanceof Error) {
			result += "\\n\\nCaused by: " + (cause.stack || (cause.name + ": " + cause.message));
			cause = cause.cause;
		} else {
			result += "\\n\\nCaused by: " + String(cause);
			break;
		}
		depth++;
	}
	if (cause != null && depth >= MAX_ERROR_CAUSE_DEPTH) {
		result += "\\n\\nCaused by: [additional error causes truncated]";
	}
	return result;
}`;

/**
 * Workflow runtime module loaded next to every deployment with workflow
 * bindings. When the broker dispatches with `suspendable`, an invocation runs
 * at most one new step: completed steps are answered from the outputs the
 * broker sends, and the step after a freshly run one throws a suspension that
 * ends the invocation. `step.sleep()` records its end time and suspends too, so
 * no invocation holds the handler's thread or waits on a timer for longer than
 * one step. Code outside steps runs again on every replay.
 */
export const WORKFLOW_RUNTIME_CODE = `
import { runWithWorkflowLogContext } from "./context-runtime.js";

var WORKFLOW_API_TIMEOUT_MS = 10000;
var WORKFLOW_STEP_API_TIMEOUT_MS = 15000;
${SERVICE_UNAVAILABLE_RUNTIME_CODE}

${FORMAT_ERROR_JS}

function __getPloyContext() {
	return globalThis[Symbol.for("__ploy-context__")];
}

function __extractTraceIdFromHeaders(headers) {
	if (!headers?.get) return null;
	const traceId = headers.get("X-Trace-Id") || headers.get("x-trace-id");
	if (traceId) return traceId;
	const traceparent = headers.get("traceparent");
	if (!traceparent) return null;
	const parts = traceparent.split("-");
	return parts.length >= 2 && parts[1] && parts[1].length === 32 ? parts[1] : null;
}

export function initializeWorkflow(service, endpoint, deploymentHost) {
	return {
		async trigger(input) {
			const traceId = __extractTraceIdFromHeaders(__getPloyContext()?.request?.headers);
			const response = await fetchBoundService("broker", service, endpoint + "trigger", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Ploy-Runtime-Host": deploymentHost,
					...(traceId ? { "X-Trace-Id": traceId } : {}),
				},
				body: JSON.stringify({ input, traceId }),
			}, WORKFLOW_API_TIMEOUT_MS);
			if (!response.ok) {
				const errorText = await response.text();
				return { success: false, error: "Workflow trigger failed: " + errorText };
			}
			return await response.json();
		},
		async getExecution(executionId) {
			const response = await fetchBoundService("broker", service, endpoint + "status", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ executionId }),
			}, WORKFLOW_API_TIMEOUT_MS);
			if (!response.ok) {
				const errorText = await response.text();
				throw new Error("Workflow status failed: " + errorText);
			}
			const data = await response.json();
			return data.execution;
		},
		async cancel(executionId) {
			const response = await fetchBoundService("broker", service, endpoint + "cancel", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ executionId }),
			}, WORKFLOW_API_TIMEOUT_MS);
			if (!response.ok) {
				const errorText = await response.text();
				return { success: false, error: "Workflow cancel failed: " + errorText };
			}
			return await response.json();
		},
	};
}

var WORKFLOW_SUSPENDED = Symbol.for("ploy.workflow.suspended");

// Thrown out of user code to end an invocation after a step. A replay of the
// workflow answers completed steps from the broker and runs the next one.
class WorkflowSuspension extends Error {
	constructor(resumeAt) {
		super("Workflow suspended");
		this.name = "WorkflowSuspension";
		this.resumeAt = resumeAt ?? null;
	}
}

function createStepContext(executionId, service, endpoint, defaultRetries, resume, state) {
	if (defaultRetries === undefined) defaultRetries = 3;
	if (!state) state = { ranStep: false, suspension: null };
	const suspendable = resume?.suspendable === true;
	const completedSteps =
		resume?.completedSteps && typeof resume.completedSteps === "object"
			? resume.completedSteps
			: null;
	const cachedStep = (stepName) =>
		completedSteps && Object.prototype.hasOwnProperty.call(completedSteps, stepName)
			? { output: completedSteps[stepName] }
			: null;
	// User code that catches the suspension cannot run further steps: every
	// later step throws it again.
	const suspend = (resumeAt) => {
		state.suspension = state.suspension ?? new WorkflowSuspension(resumeAt);
		throw state.suspension;
	};
	const pendingSleep = (output) =>
		output && typeof output.resumeAt === "number" && output.resumeAt > Date.now()
			? output.resumeAt
			: null;
	const completeStep = async (body) => {
		const response = await fetchBoundService("broker", service, endpoint + "step/complete", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body,
		}, WORKFLOW_STEP_API_TIMEOUT_MS);
		if (!response.ok) {
			throw new Error("Failed to save step result: " + await response.text());
		}
	};
	let stepIndex = 0;
	const logWorkflowStep = (level, message, workflowLogContext, payload) => {
		const args = payload === undefined ? [message] : [message, payload];
		return runWithWorkflowLogContext(workflowLogContext, () => {
			console[level](...args);
		});
	};
	return {
		async run(stepName, fn, options) {
			const currentStepIndex = stepIndex++;
			if (state.suspension) throw state.suspension;
			const cached = cachedStep(stepName);
			if (cached) return cached.output;
			if (suspendable && state.ranStep) suspend(null);
			const maxRetries = options?.retries ?? defaultRetries;
			const buildWorkflowLogContext = (attempt) => ({
				workflowExecutionId: executionId,
				stepName,
				stepIndex: currentStepIndex,
				attempt,
				maxRetries,
			});
			const startResponse = await fetchBoundService("broker", service, endpoint + "step/start", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ executionId, stepName, stepIndex: currentStepIndex, input: options?.input }),
			}, WORKFLOW_STEP_API_TIMEOUT_MS);
			if (!startResponse.ok) {
				throw new Error("Failed to start step: " + await startResponse.text());
			}
			const startResult = await startResponse.json();
			if (startResult.alreadyCompleted) {
				logWorkflowStep("info", "Workflow step reused cached result", buildWorkflowLogContext(0), {
					stepName,
					stepIndex: currentStepIndex,
				});
				return startResult.output;
			}
			logWorkflowStep("info", "Workflow step started", buildWorkflowLogContext(1), {
				stepName,
				stepIndex: currentStepIndex,
				maxRetries,
			});
			const startTime = Date.now();
			let lastError = null;
			for (let attempt = 0; attempt <= maxRetries; attempt++) {
				let result;
				let succeeded = false;
				try {
					result = await runWithWorkflowLogContext(
						buildWorkflowLogContext(attempt + 1),
						() => fn(),
					);
					succeeded = true;
				} catch (error) {
					lastError = error instanceof Error ? error : new Error(String(error));
				}
				if (succeeded) {
					const durationMs = Date.now() - startTime;
					// A result the broker did not save would make every replay run the
					// step again, so failing to save it fails the workflow.
					await completeStep(JSON.stringify({ executionId, stepName, input: options?.input, output: result, durationMs, attempt: attempt + 1, maxRetries }));
					state.ranStep = true;
					logWorkflowStep("info", "Workflow step finished", buildWorkflowLogContext(attempt + 1), {
						stepName,
						stepIndex: currentStepIndex,
						durationMs,
						attempt: attempt + 1,
						maxRetries,
					});
					return result;
				}
				if (attempt < maxRetries) {
					const durationMs = Date.now() - startTime;
					const retryResponse = await fetchBoundService("broker", service, endpoint + "step/retry", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ executionId, stepName, input: options?.input, error: formatErrorForStorage(lastError), durationMs, attempt: attempt + 1, maxRetries }),
					}, WORKFLOW_STEP_API_TIMEOUT_MS);
					if (!retryResponse.ok) {
						throw new Error("Failed to record step retry: " + await retryResponse.text());
					}
					logWorkflowStep("warn", "Workflow step retry scheduled", buildWorkflowLogContext(attempt + 1), {
						stepName,
						stepIndex: currentStepIndex,
						error: formatErrorForStorage(lastError),
						durationMs,
						attempt: attempt + 1,
						maxRetries,
					});
					await new Promise(resolve => setTimeout(resolve, Math.min(1000 * Math.pow(2, attempt), 30000)));
				}
			}
			const durationMs = Date.now() - startTime;
			await fetchBoundService("broker", service, endpoint + "step/fail", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ executionId, stepName, input: options?.input, error: formatErrorForStorage(lastError || new Error("Step execution failed")), durationMs, attempt: maxRetries + 1, maxRetries }),
			}, WORKFLOW_STEP_API_TIMEOUT_MS);
			logWorkflowStep("error", "Workflow step failed", buildWorkflowLogContext(maxRetries + 1), {
				stepName,
				stepIndex: currentStepIndex,
				error: formatErrorForStorage(lastError || new Error("Step execution failed")),
				durationMs,
				attempt: maxRetries + 1,
				maxRetries,
			});
			throw lastError || new Error("Step execution failed");
		},
		async sleep(durationMs) {
			const sleepStepIndex = stepIndex;
			const stepName = "__sleep_" + stepIndex++;
			if (state.suspension) throw state.suspension;
			if (suspendable) {
				// A durable sleep records when it ends and suspends; the broker
				// dispatches the execution again at that time.
				const cached = cachedStep(stepName);
				if (cached) {
					const resumeAt = pendingSleep(cached.output);
					if (resumeAt !== null) suspend(resumeAt);
					return;
				}
				const startResponse = await fetchBoundService("broker", service, endpoint + "step/start", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ executionId, stepName, stepIndex: sleepStepIndex, input: { sleptMs: durationMs } }),
				}, WORKFLOW_STEP_API_TIMEOUT_MS);
				if (!startResponse.ok) {
					throw new Error("Failed to start step: " + await startResponse.text());
				}
				const startResult = await startResponse.json();
				if (startResult.alreadyCompleted) {
					const resumeAt = pendingSleep(startResult.output);
					if (resumeAt !== null) suspend(resumeAt);
					return;
				}
				const resumeAt = Date.now() + durationMs;
				await completeStep(JSON.stringify({ executionId, stepName, input: { sleptMs: durationMs }, output: { sleptMs: durationMs, resumeAt }, durationMs: 0, attempt: 1, maxRetries: 0 }));
				suspend(resumeAt);
			}
			const workflowLogContext = {
				workflowExecutionId: executionId,
				stepName,
				stepIndex: sleepStepIndex,
				attempt: 1,
				maxRetries: 0,
			};
			logWorkflowStep("info", "Workflow step started", workflowLogContext, {
				stepName,
				stepIndex: sleepStepIndex,
				maxRetries: 0,
			});
			await fetchBoundService("broker", service, endpoint + "step/start", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ executionId, stepName, stepIndex: sleepStepIndex, input: { sleptMs: durationMs } }),
			}, WORKFLOW_STEP_API_TIMEOUT_MS);
			await runWithWorkflowLogContext(workflowLogContext, () => new Promise(resolve => setTimeout(resolve, durationMs)));
			await fetchBoundService("broker", service, endpoint + "step/complete", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ executionId, stepName, input: { sleptMs: durationMs }, output: { sleptMs: durationMs }, durationMs, attempt: 1, maxRetries: 0 }),
			}, WORKFLOW_STEP_API_TIMEOUT_MS);
			logWorkflowStep("info", "Workflow step finished", workflowLogContext, {
				stepName,
				stepIndex: sleepStepIndex,
				durationMs,
				attempt: 1,
				maxRetries: 0,
			});
		},
	};
}

export async function executeWorkflow(executionId, workflowFn, input, env, service, endpoint, defaultRetries, onError, resume) {
	const state = { ranStep: false, suspension: null };
	const step = createStepContext(executionId, service, endpoint, defaultRetries, resume, state);
	const context = { input, env, step };
	const suspended = () => ({ [WORKFLOW_SUSPENDED]: true, resumeAt: state.suspension.resumeAt });
	try {
		const output = await workflowFn(context);
		if (state.suspension) return suspended();
		await fetchBoundService("broker", service, endpoint + "complete", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ executionId, output }),
		}, WORKFLOW_STEP_API_TIMEOUT_MS);
		return output;
	} catch (error) {
		if (state.suspension) return suspended();
		if (onError) {
			try {
				const err = error instanceof Error ? error : new Error(String(error));
				await onError(err, context);
			} catch (hookErr) {
				console.error("[workflow] onError hook threw:", hookErr);
			}
		}
		await fetchBoundService("broker", service, endpoint + "fail", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ executionId, error: formatErrorForStorage(error) }),
		}, WORKFLOW_STEP_API_TIMEOUT_MS);
		throw error;
	}
}`;
