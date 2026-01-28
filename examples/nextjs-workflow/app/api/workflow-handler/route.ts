import { NextResponse } from "next/server";

/**
 * Workflow handler endpoint for development mode.
 *
 * In production, workflow executions are handled by the ploy.ts handler via workerd.
 * In development with Next.js, this endpoint receives workflow executions from
 * the initPloyForDev() trigger and runs them with step context.
 */
export async function POST(request: Request) {
	try {
		// Extract workflow headers
		const workflowName = request.headers.get("X-Ploy-Workflow-Name");
		const executionId = request.headers.get("X-Ploy-Execution-Id");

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

		// Get the mock server URL from environment or default
		const apiUrl = process.env.PLOY_MOCK_SERVER_URL || "http://localhost:4003";

		// Create step context for tracking workflow progress
		let stepIndex = 0;

		const step = {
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
						executionId,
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
								executionId,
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
						executionId,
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
						executionId,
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
						executionId,
						stepName: sleepStepName,
						output: { sleptMs: durationMs },
						durationMs,
					}),
				});
			},
		};

		// Run the workflow based on name
		// This is where you would dispatch to different workflow functions
		// For this example, we implement data_processing inline
		if (workflowName === "data_processing") {
			const typedInput = input as { action: string; value: number };
			const steps: string[] = [];

			// Step 1: Validate input
			const validation = await step.run("validate", async () => {
				if (!typedInput.action) {
					throw new Error("Missing action");
				}
				steps.push("validate");
				return {
					valid: true,
					action: typedInput.action,
					value: typedInput.value,
				};
			});

			// Step 2: Process the value based on action
			const processed = await step.run("process", async () => {
				let result: number;
				switch (validation.action) {
					case "double":
						result = validation.value * 2;
						break;
					case "square":
						result = validation.value * validation.value;
						break;
					case "increment":
						result = validation.value + 1;
						break;
					default:
						result = validation.value;
				}
				steps.push("process");
				return { processedValue: result };
			});

			const output = {
				action: typedInput.action,
				originalValue: typedInput.value,
				processedValue: processed.processedValue,
				steps,
			};

			// Mark workflow as complete
			await fetch(`${apiUrl}/workflow/complete`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ executionId, output }),
			});

			// eslint-disable-next-line no-console
			console.log("[Workflow Handler] Workflow completed:", output);

			return NextResponse.json({ success: true, output });
		}

		// Unknown workflow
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
	} catch (error) {
		// eslint-disable-next-line no-console
		console.error("[Workflow Handler] Error:", error);

		// Try to mark workflow as failed
		const executionId = request.headers.get("X-Ploy-Execution-Id");
		if (executionId) {
			const apiUrl =
				process.env.PLOY_MOCK_SERVER_URL || "http://localhost:4003";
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
