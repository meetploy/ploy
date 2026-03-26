export default {
	workflows: {
		data_processing: {
			handler: async ({
				input,
				step,
			}: WorkflowContext<PloyEnv, { action: string; value: number }>): Promise<{
				action: string;
				originalValue: number;
				processedValue: number;
				steps: string[];
			}> => {
				// eslint-disable-next-line no-console
				console.log("[ploy.ts] Starting workflow with input:", input);

				const steps: string[] = [];

				const validation = await step.run(
					"validate_request",
					() => {
						if (!input.action) {
							throw new Error("Missing action");
						}
						if (!Number.isFinite(input.value)) {
							throw new Error("Value must be a finite number");
						}
						steps.push("validate_request");
						return {
							valid: true,
							action: input.action.trim().toLowerCase(),
							value: input.value,
						};
					},
					{
						input: {
							rawInput: input,
							allowedActions: ["double", "square", "increment"],
						},
					},
				);

				const plan = await step.run(
					"plan_transformation",
					() => {
						return {
							operation: validation.action,
							operand: validation.value,
							note: `Apply ${validation.action} to ${String(validation.value)}`,
						};
					},
					{
						input: {
							action: validation.action,
							value: validation.value,
						},
					},
				);

				// Step 3: Sleep to simulate processing time (3 seconds)
				await step.sleep(3000);
				steps.push("sleep");

				let transformAttempt = 0;
				const processed = await step.run(
					"transform_value",
					() => {
						transformAttempt += 1;
						if (plan.operation === "square" && transformAttempt === 1) {
							throw new Error("Temporary math worker timeout");
						}

						let result: number;
						switch (plan.operation) {
							case "double":
								result = plan.operand * 2;
								break;
							case "square":
								result = plan.operand * plan.operand;
								break;
							case "increment":
								result = plan.operand + 1;
								break;
							default:
								result = plan.operand;
						}
						steps.push("transform_value");
						return { processedValue: result, attempt: transformAttempt };
					},
					{
						retries: 1,
						input: {
							operation: plan.operation,
							operand: plan.operand,
							note: plan.note,
						},
					},
				);

				const summary = await step.run(
					"summarize_result",
					() => {
						steps.push("summarize_result");
						return {
							action: validation.action,
							originalValue: validation.value,
							processedValue: processed.processedValue,
							attempts: processed.attempt,
						};
					},
					{
						input: {
							validation,
							plan,
							processed,
						},
					},
				);

				return {
					action: summary.action,
					originalValue: summary.originalValue,
					processedValue: summary.processedValue,
					steps,
				};
			},
		},
	},
} satisfies Ploy;
