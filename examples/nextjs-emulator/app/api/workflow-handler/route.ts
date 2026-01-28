import { NextResponse } from "next/server";

import { getPloyContext } from "@meetploy/nextjs";

import ploy from "../../ploy";

import type { WorkflowStep } from "@meetploy/types";

/**
 * Workflow handler endpoint for development mode.
 *
 * This endpoint receives workflow executions from the emulator
 * and invokes the actual ploy.ts workflow handler, just like workerd does in production.
 */
export async function POST(request: Request) {
	// Get the mock server URL from environment or default
	const apiUrl = process.env.PLOY_MOCK_SERVER_URL || "http://localhost:4003";
	let executionId: string | null = null;

	try {
		// Extract workflow headers
		const workflowName = request.headers.get("X-Ploy-Workflow-Name");
		executionId = request.headers.get("X-Ploy-Execution-Id");

		if (!workflowName || !executionId) {
			return NextResponse.json(
				{ success: false, error: "Missing workflow headers" },
				{ status: 400 },
			);
		}

		// Parse the input
		const input = await request.json();

		// eslint-disable-next-line no-console
		console.log("[Workflow Handler] Starting workflow:", {
			workflowName,
			executionId,
			input,
		});

		// Get the Ploy context (env bindings)
		const { env } = getPloyContext();

		// Check if the workflow exists in ploy.ts
		if (!ploy.workflows || !(workflowName in ploy.workflows)) {
			const errorMessage = `Unknown workflow: ${workflowName}`;
			await fetch(`${apiUrl}/workflow/fail`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ executionId, error: errorMessage }),
			});
			return NextResponse.json(
				{ success: false, error: errorMessage },
				{ status: 400 },
			);
		}

		// Create the step context that proxies to the mock server
		const execId = executionId;
		let stepIndex = 0;

		const step: WorkflowStep = {
			async run<T>(
				stepName: string,
				fn: () => T | Promise<T>,
				options?: { retries?: number },
			): Promise<T> {
				const currentStepIndex = stepIndex++;
				const maxRetries = options?.retries ?? 0;

				// Start the step
				const startResponse = await fetch(`${apiUrl}/workflow/step/start`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						executionId: execId,
						stepName,
						stepIndex: currentStepIndex,
					}),
				});

				if (!startResponse.ok) {
					throw new Error(
						`Failed to start step: ${await startResponse.text()}`,
					);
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

						await fetch(`${apiUrl}/workflow/step/complete`, {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({
								executionId: execId,
								stepName,
								output: result,
								durationMs,
							}),
						});

						return result;
					} catch (error) {
						lastError =
							error instanceof Error ? error : new Error(String(error));
						if (attempt < maxRetries) {
							await new Promise<void>((resolve) => {
								setTimeout(
									resolve,
									Math.min(1000 * Math.pow(2, attempt), 30000),
								);
							});
						}
					}
				}

				const durationMs = Date.now() - startTime;
				await fetch(`${apiUrl}/workflow/step/fail`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						executionId: execId,
						stepName,
						error: lastError?.message || "Step execution failed",
						durationMs,
					}),
				});

				throw lastError;
			},

			async sleep(durationMs: number): Promise<void> {
				const sleepStepName = "__sleep_" + stepIndex++;

				await fetch(`${apiUrl}/workflow/step/start`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						executionId: execId,
						stepName: sleepStepName,
						stepIndex: stepIndex - 1,
					}),
				});

				await new Promise<void>((resolve) => {
					setTimeout(resolve, durationMs);
				});

				await fetch(`${apiUrl}/workflow/step/complete`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						executionId: execId,
						stepName: sleepStepName,
						output: { sleptMs: durationMs },
						durationMs,
					}),
				});
			},
		};

		// Get the workflow function from ploy.ts
		const workflowFn =
			ploy.workflows[workflowName as keyof typeof ploy.workflows];

		// Invoke the actual ploy.ts workflow with the step context
		const output = await workflowFn({
			input,
			step,
			env: env as PloyEnv,
		});

		// Mark workflow as complete
		await fetch(`${apiUrl}/workflow/complete`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ executionId, output }),
		});

		// eslint-disable-next-line no-console
		console.log("[Workflow Handler] Workflow completed:", output);

		return NextResponse.json({ success: true, output });
	} catch (error) {
		// eslint-disable-next-line no-console
		console.error("[Workflow Handler] Error:", error);

		// Try to mark workflow as failed
		if (executionId) {
			await fetch(`${apiUrl}/workflow/fail`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					executionId,
					error: error instanceof Error ? error.message : String(error),
				}),
			}).catch(() => {});
		}

		return NextResponse.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			{ status: 500 },
		);
	}
}
