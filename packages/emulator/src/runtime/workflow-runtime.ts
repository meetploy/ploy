export const WORKFLOW_RUNTIME_CODE = `
interface WorkflowTriggerResult {
  success: boolean;
  executionId?: string;
  error?: string;
}

interface WorkflowStatusResult {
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
    }>;
  };
  error?: string;
}

interface WorkflowCancelResult {
  success: boolean;
  error?: string;
}

interface Workflow<TInput = unknown> {
  trigger: (input: TInput) => Promise<WorkflowTriggerResult>;
  status: (executionId: string) => Promise<WorkflowStatusResult>;
  cancel: (executionId: string) => Promise<WorkflowCancelResult>;
}

export function initializeWorkflow<TInput = unknown>(
  workflowName: string,
  serviceUrl: string
): Workflow<TInput> {
  return {
    async trigger(input: TInput): Promise<WorkflowTriggerResult> {
      const response = await fetch(serviceUrl + "/workflow/trigger", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workflowName, input }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        return { success: false, error: "Workflow trigger failed: " + errorText };
      }

      return await response.json();
    },

    async status(executionId: string): Promise<WorkflowStatusResult> {
      const response = await fetch(serviceUrl + "/workflow/status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ executionId }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        return { success: false, error: "Workflow status failed: " + errorText };
      }

      return await response.json();
    },

    async cancel(executionId: string): Promise<WorkflowCancelResult> {
      const response = await fetch(serviceUrl + "/workflow/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ executionId }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        return { success: false, error: "Workflow cancel failed: " + errorText };
      }

      return await response.json();
    },
  };
}

interface WorkflowStepContext {
  run: <T>(stepName: string, fn: () => T | Promise<T>, options?: { retries?: number }) => Promise<T>;
  sleep: (durationMs: number) => Promise<void>;
}

interface WorkflowContext<TInput = unknown, TEnv = unknown> {
  input: TInput;
  env: TEnv;
  step: WorkflowStepContext;
}

export function createStepContext(executionId: string, serviceUrl: string): WorkflowStepContext {
  let stepIndex = 0;

  return {
    async run<T>(stepName: string, fn: () => T | Promise<T>, options?: { retries?: number }): Promise<T> {
      const currentStepIndex = stepIndex++;
      const maxRetries = options?.retries ?? 0;

      const startResponse = await fetch(serviceUrl + "/workflow/step/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ executionId, stepName, stepIndex: currentStepIndex }),
      });

      if (!startResponse.ok) {
        const errorText = await startResponse.text();
        throw new Error("Failed to start step: " + errorText);
      }

      const startResult = await startResponse.json();

      if (startResult.alreadyCompleted) {
        return startResult.output as T;
      }

      const startTime = Date.now();
      let lastError: Error | null = null;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const result = await fn();
          const durationMs = Date.now() - startTime;

          await fetch(serviceUrl + "/workflow/step/complete", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ executionId, stepName, output: result, durationMs }),
          });

          return result;
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error));
          if (attempt < maxRetries) {
            await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * Math.pow(2, attempt), 30000)));
          }
        }
      }

      const durationMs = Date.now() - startTime;
      await fetch(serviceUrl + "/workflow/step/fail", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ executionId, stepName, error: lastError?.message || "Step execution failed", durationMs }),
      });

      throw lastError;
    },

    async sleep(durationMs: number): Promise<void> {
      const stepName = "__sleep_" + stepIndex++;

      await fetch(serviceUrl + "/workflow/step/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ executionId, stepName, stepIndex: stepIndex - 1 }),
      });

      await new Promise((resolve) => setTimeout(resolve, durationMs));

      await fetch(serviceUrl + "/workflow/step/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ executionId, stepName, output: { sleptMs: durationMs }, durationMs }),
      });
    },
  };
}

export async function executeWorkflow<TInput, TOutput, TEnv>(
  executionId: string,
  workflowFn: (context: WorkflowContext<TInput, TEnv>) => Promise<TOutput>,
  input: TInput,
  env: TEnv,
  serviceUrl: string
): Promise<TOutput> {
  const step = createStepContext(executionId, serviceUrl);
  const context: WorkflowContext<TInput, TEnv> = { input, env, step };

  try {
    const output = await workflowFn(context);

    await fetch(serviceUrl + "/workflow/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ executionId, output }),
    });

    return output;
  } catch (error) {
    await fetch(serviceUrl + "/workflow/fail", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ executionId, error: error instanceof Error ? error.message : String(error) }),
    });

    throw error;
  }
}
`;
