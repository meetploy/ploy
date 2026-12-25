import {
	FORMAT_ERROR_FOR_STORAGE_JS,
	SERVICE_UNAVAILABLE_RUNTIME_CODE,
	WORKFLOW_DISPATCH_HEADER,
	WORKFLOW_STEP_RUNTIME_JS,
} from "@meetploy/shared";

// formatErrorForStorage, injected into both the workflow runtime module and the
// generated worker wrapper.
export const FORMAT_ERROR_JS = FORMAT_ERROR_FOR_STORAGE_JS;

/**
 * Workflow runtime module loaded next to every deployment with workflow
 * bindings. Steps, suspension and durable sleep come from the shared
 * createWorkflowRuntime (packages/shared/src/workflow-step-runtime.ts); this
 * module binds it to the broker service and the log context.
 */
export const WORKFLOW_RUNTIME_CODE = `
import { runWithWorkflowLogContext } from "./context-runtime.js";

var WORKFLOW_API_TIMEOUT_MS = 10000;
var WORKFLOW_STEP_API_TIMEOUT_MS = 15000;
${SERVICE_UNAVAILABLE_RUNTIME_CODE}

${FORMAT_ERROR_JS}

${WORKFLOW_STEP_RUNTIME_JS}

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

// Resolves with the workflow's output, or with a value carrying
// Symbol.for("ploy.workflow.suspended") when the invocation stopped after a step.
export async function executeWorkflow(executionId, workflowFn, input, env, service, endpoint, defaultRetries, onError, resume, dispatch) {
	const runtime = createWorkflowRuntime({
		post: (path, body) => fetchBoundService("broker", service, endpoint + path, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(dispatch ? { "${WORKFLOW_DISPATCH_HEADER}": dispatch } : {}),
			},
			body,
		}, WORKFLOW_STEP_API_TIMEOUT_MS),
		withLogContext: runWithWorkflowLogContext,
		formatError: formatErrorForStorage,
	});
	return await runtime.executeWorkflow(executionId, workflowFn, input, env, defaultRetries, onError, resume);
}`;
