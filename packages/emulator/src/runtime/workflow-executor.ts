/**
 * Workflow execution runtime — proper TypeScript module.
 *
 * Contains the step context and execution orchestration logic used by:
 * - The emulator's bundled worker wrapper (via the WORKFLOW_RUNTIME_CODE string)
 * - The @meetploy/nextjs handler (imported directly)
 *
 * This is the single source of truth for workflow step execution logic.
 */

import type { WorkflowStep, WorkflowContext } from "@meetploy/types";

/**
 * Create a step context that communicates with the emulator's mock server
 * to track step execution state (start, complete, fail, idempotency).
 */
export function createStepContext(
	executionId: string,
	serviceUrl: string,
	defaultRetries: number = 3,
): WorkflowStep {
	let stepIndex = 0;

	return {
		async run<T>(
			stepName: string,
			fn: () => T | Promise<T>,
			options?: { retries?: number },
		): Promise<T> {
			const currentStepIndex = stepIndex++;
			const maxRetries = options?.retries ?? defaultRetries;

			const startResponse = await fetch(`${serviceUrl}/workflow/step/start`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					executionId,
					stepName,
					stepIndex: currentStepIndex,
				}),
			});

			if (!startResponse.ok) {
				const errorText = await startResponse.text();
				throw new Error(`Failed to start step: ${errorText}`);
			}

			const startResult = (await startResponse.json()) as {
				success: boolean;
				alreadyCompleted?: boolean;
				output?: T;
			};

			if (startResult.alreadyCompleted) {
				return startResult.output as T;
			}

			const startTime = Date.now();
			let lastError: Error | null = null;

			for (let attempt = 0; attempt <= maxRetries; attempt++) {
				try {
					const result = await fn();
					const durationMs = Date.now() - startTime;

					await fetch(`${serviceUrl}/workflow/step/complete`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							executionId,
							stepName,
							output: result,
							durationMs,
							attempt: attempt + 1,
							maxRetries,
						}),
					});

					return result;
				} catch (error) {
					lastError = error instanceof Error ? error : new Error(String(error));
					if (attempt < maxRetries) {
						await new Promise<void>((resolve) => {
							setTimeout(resolve, Math.min(1000 * Math.pow(2, attempt), 30000));
						});
					}
				}
			}

			const durationMs = Date.now() - startTime;
			await fetch(`${serviceUrl}/workflow/step/fail`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					executionId,
					stepName,
					error: lastError?.message ?? "Step execution failed",
					durationMs,
					attempt: maxRetries + 1,
					maxRetries,
				}),
			});

			throw lastError ?? new Error("Step execution failed");
		},

		async sleep(durationMs: number): Promise<void> {
			const sleepStepName = `__sleep_${String(stepIndex++)}`;

			await fetch(`${serviceUrl}/workflow/step/start`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					executionId,
					stepName: sleepStepName,
					stepIndex: stepIndex - 1,
				}),
			});

			await new Promise<void>((resolve) => {
				setTimeout(resolve, durationMs);
			});

			await fetch(`${serviceUrl}/workflow/step/complete`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					executionId,
					stepName: sleepStepName,
					output: { sleptMs: durationMs },
					durationMs,
				}),
			});
		},
	};
}

/**
 * Execute a workflow: create step context, run the handler, and report
 * completion or failure back to the mock server.
 */
export async function executeWorkflow<TInput, TOutput, TEnv>(
	executionId: string,
	workflowFn: (context: WorkflowContext<TEnv, TInput>) => Promise<TOutput>,
	input: TInput,
	env: TEnv,
	serviceUrl: string,
	defaultRetries: number = 3,
	onError?: (
		error: Error,
		context: WorkflowContext<TEnv, TInput>,
	) => Promise<void>,
): Promise<TOutput> {
	const step = createStepContext(executionId, serviceUrl, defaultRetries);
	const context: WorkflowContext<TEnv, TInput> = { input, env, step };

	try {
		const output = await workflowFn(context);

		await fetch(`${serviceUrl}/workflow/complete`, {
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
				// eslint-disable-next-line no-console
				console.error("Workflow onError handler threw:", onErrorError);
			}
		}

		await fetch(`${serviceUrl}/workflow/fail`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				executionId,
				error: error instanceof Error ? error.message : String(error),
			}),
		});

		throw error;
	}
}
