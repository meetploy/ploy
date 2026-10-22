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

interface WorkflowStepContext {
  run: <T>(stepName: string, fn: () => T | Promise<T>, options?: { retries?: number; input?: unknown }) => Promise<T>;
  sleep: (durationMs: number) => Promise<void>;
}

interface WorkflowContext<TInput = unknown, TEnv = unknown> {
  input: TInput;
  env: TEnv;
  step: WorkflowStepContext;
}

const MAX_ERROR_CAUSE_DEPTH = 5;

function formatErrorForStorage(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }

  let result = error.stack || error.name + ": " + error.message;
  const seen = new Set<unknown>();
  let cause: unknown = error.cause;
  let depth = 0;

  while (cause !== null && cause !== undefined && depth < MAX_ERROR_CAUSE_DEPTH) {
    if (seen.has(cause)) {
      result += "\\n\\nCaused by: [cycle detected in error causes]";
      break;
    }

    seen.add(cause);

    if (cause instanceof Error) {
      result += "\\n\\nCaused by: " + (cause.stack || cause.name + ": " + cause.message);
      cause = cause.cause;
    } else {
      result += "\\n\\nCaused by: " + (typeof cause === "string" ? cause : JSON.stringify(cause));
      break;
    }

    depth++;
  }

  if (cause !== null && cause !== undefined && depth >= MAX_ERROR_CAUSE_DEPTH) {
    result += "\\n\\nCaused by: [additional error causes truncated]";
  }

  return result;
}

export function createStepContext(executionId: string, serviceUrl: string, defaultRetries: number = 3): WorkflowStepContext {
  let stepIndex = 0;

  return {
    async run<T>(stepName: string, fn: () => T | Promise<T>, options?: { retries?: number; input?: unknown }): Promise<T> {
      const currentStepIndex = stepIndex++;
      const maxRetries = options?.retries ?? defaultRetries;

      const startResponse = await fetch(serviceUrl + "/workflow/step/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ executionId, stepName, stepIndex: currentStepIndex, input: options?.input }),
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
            body: JSON.stringify({ executionId, stepName, input: options?.input, output: result, durationMs, attempt: attempt + 1, maxRetries }),
          });

          return result;
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error));
          if (attempt < maxRetries) {
            const durationMs = Date.now() - startTime;
            const retryResponse = await fetch(serviceUrl + "/workflow/step/retry", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ executionId, stepName, input: options?.input, error: formatErrorForStorage(lastError), durationMs, attempt: attempt + 1, maxRetries }),
            });

            if (!retryResponse.ok) {
              const errorText = await retryResponse.text();
              throw new Error("Failed to record step retry: " + errorText);
            }

            await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * Math.pow(2, attempt), 30000)));
          }
        }
      }

      const durationMs = Date.now() - startTime;
      await fetch(serviceUrl + "/workflow/step/fail", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ executionId, stepName, input: options?.input, error: formatErrorForStorage(lastError || new Error("Step execution failed")), durationMs, attempt: maxRetries + 1, maxRetries }),
      });

      throw lastError;
    },

    async sleep(durationMs: number): Promise<void> {
      const stepName = "__sleep_" + stepIndex++;

      await fetch(serviceUrl + "/workflow/step/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ executionId, stepName, stepIndex: stepIndex - 1, input: { sleptMs: durationMs } }),
      });

      await new Promise((resolve) => setTimeout(resolve, durationMs));

      await fetch(serviceUrl + "/workflow/step/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ executionId, stepName, input: { sleptMs: durationMs }, output: { sleptMs: durationMs }, durationMs, attempt: 1, maxRetries: 0 }),
      });
    },
  };
}

export async function executeWorkflow<TInput, TOutput, TEnv>(
  executionId: string,
  workflowFn: (context: WorkflowContext<TInput, TEnv>) => Promise<TOutput>,
  input: TInput,
  env: TEnv,
  serviceUrl: string,
  defaultRetries: number = 3,
  onError?: (error: Error, context: WorkflowContext<TInput, TEnv>) => Promise<void>
): Promise<TOutput> {
  const step = createStepContext(executionId, serviceUrl, defaultRetries);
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
    if (onError) {
      try {
        const err = error instanceof Error ? error : new Error(String(error));
        await onError(err, context);
      } catch (onErrorError) {
        console.error("Workflow onError handler threw:", onErrorError);
      }
    }

    await fetch(serviceUrl + "/workflow/fail", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ executionId, error: error instanceof Error ? error.message : String(error) }),
    });

    throw error;
  }
}
`;
