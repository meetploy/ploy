import {
	createWorkflowRuntime,
	formatErrorForStorage,
} from "./workflow-step-runtime.js";

// Bound to fixed names: a bundler may rename the functions themselves.

/** Declares formatErrorForStorage in a runtime module built from a string. */
export const FORMAT_ERROR_FOR_STORAGE_JS = `var formatErrorForStorage = ${formatErrorForStorage.toString()};`;

/** Declares createWorkflowRuntime in a runtime module built from a string. */
export const WORKFLOW_STEP_RUNTIME_JS = `var createWorkflowRuntime = ${createWorkflowRuntime.toString()};`;

/** Workflow runtime module of the local emulator's worker wrapper. */
export const WORKFLOW_RUNTIME_CODE = `
interface WorkflowExecution {
  id: string;
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  result?: unknown;
  error?: string;
}

interface Workflow<TInput = unknown> {
  trigger: (input: TInput) => Promise<{ executionId: string }>;
  getExecution: (executionId: string) => Promise<WorkflowExecution>;
  cancel: (executionId: string) => Promise<void>;
}

export function initializeWorkflow<TInput = unknown>(
  workflowName: string,
  serviceUrl: string
): Workflow<TInput> {
  return {
    async trigger(input: TInput): Promise<{ executionId: string }> {
      const response = await fetch(serviceUrl + "/workflow/trigger", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workflowName, input }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("Workflow trigger failed: " + errorText);
      }

      const result = await response.json();
      if (!result.success) {
        throw new Error(result.error || "Workflow trigger failed");
      }

      return { executionId: result.executionId };
    },

    async getExecution(executionId: string): Promise<WorkflowExecution> {
      const response = await fetch(serviceUrl + "/workflow/status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ executionId }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("Workflow status failed: " + errorText);
      }

      const result = await response.json();
      if (!result.success) {
        throw new Error(result.error || "Workflow status failed");
      }

      const exec = result.execution;
      return {
        id: exec.id,
        status: exec.status,
        result: exec.output,
        error: exec.error,
      };
    },

    async cancel(executionId: string): Promise<void> {
      const response = await fetch(serviceUrl + "/workflow/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ executionId }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("Workflow cancel failed: " + errorText);
      }

      const result = await response.json();
      if (!result.success) {
        throw new Error(result.error || "Workflow cancel failed");
      }
    },
  };
}

${FORMAT_ERROR_FOR_STORAGE_JS}

${WORKFLOW_STEP_RUNTIME_JS}

function createRuntime(serviceUrl: string) {
  return createWorkflowRuntime({
    post: (path: string, body: string) =>
      fetch(serviceUrl + "/workflow/" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(15000),
      }),
    formatError: formatErrorForStorage,
  });
}

export function isWorkflowSuspended(value: unknown): value is { resumeAt: number | null } {
  return createRuntime("").isSuspended(value);
}

export async function executeWorkflow(
  executionId: string,
  workflowFn: (context: unknown) => unknown,
  input: unknown,
  env: unknown,
  serviceUrl: string,
  defaultRetries: number = 3,
  onError?: (error: Error, context: unknown) => unknown,
  resume?: { suspendable?: boolean },
): Promise<unknown> {
  return createRuntime(serviceUrl).executeWorkflow(executionId, workflowFn, input, env, defaultRetries, onError, resume);
}
`;

export const WORKFLOW_ACKNOWLEDGEMENT_PENDING =
	"[ploy:workflow-acknowledgement-pending]";
