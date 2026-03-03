/**
 * Workflow binding factory for injection into workerd bundles via esbuild.
 *
 * Only contains initializeWorkflow() — the binding factory that creates
 * trigger/getExecution/cancel clients. The step execution logic
 * (createStepContext, executeWorkflow) lives in workflow-executor.ts
 * and is read at bundle time by the bundler plugin.
 */
export const WORKFLOW_BINDING_CODE = `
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
`;
