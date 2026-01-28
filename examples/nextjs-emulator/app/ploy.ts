import type {
	ExecutionContext,
	Ploy,
	QueueMessageEvent,
	WorkflowContext,
} from "@meetploy/types";

export default {
	async message(
		event: QueueMessageEvent,
		_env: PloyEnv,
		_ctx: ExecutionContext,
	): Promise<void> {
		// eslint-disable-next-line no-console
		console.log("[ploy.ts] Received queue message:", {
			id: event.id,
			queue: event.queueName,
			payload: event.payload,
			attempt: event.attempt,
		});
	},

	workflows: {
		async data_processing({
			input,
			step,
		}: WorkflowContext<PloyEnv, { action: string; value: number }>): Promise<{
			action: string;
			originalValue: number;
			processedValue: number;
			steps: string[];
		}> {
			// eslint-disable-next-line no-console
			console.log("[ploy.ts] Starting workflow with input:", input);

			const steps: string[] = [];

			// Step 1: Validate input
			const validation = await step.run("validate", async () => {
				if (!input.action) {
					throw new Error("Missing action");
				}
				steps.push("validate");
				return { valid: true, action: input.action, value: input.value };
			});

			// Step 2: Sleep to simulate processing time (3 seconds)
			await step.sleep(3000);
			steps.push("sleep");

			// Step 3: Process the value based on action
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

			return {
				action: input.action,
				originalValue: input.value,
				processedValue: processed.processedValue,
				steps,
			};
		},
	},
} satisfies Ploy<PloyEnv>;
