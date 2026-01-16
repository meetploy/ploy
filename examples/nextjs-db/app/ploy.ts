import type {
	ExecutionContext,
	Ploy,
	QueueMessageEvent,
	WorkflowContext,
} from "@meetploy/types";

export default {
	async message(
		event: QueueMessageEvent,
		env: PloyEnv,
		_ctx: ExecutionContext,
	): Promise<void> {
		// eslint-disable-next-line no-console
		console.log("[ploy.ts] Received queue message:", {
			id: event.id,
			queue: event.queueName,
			payload: event.payload,
			attempt: event.attempt,
		});

		// Store the processed message in the database for verification
		const payload = event.payload as { action?: string; data?: unknown };

		try {
			await env.DB.prepare(
				"INSERT INTO processed_messages (message_id, queue_name, payload, processed_at) VALUES (?, ?, ?, ?)",
			)
				.bind(
					event.id,
					event.queueName,
					JSON.stringify(payload),
					new Date().toISOString(),
				)
				.run();

			// eslint-disable-next-line no-console
			console.log("[ploy.ts] Message stored in database:", event.id);
		} catch (error) {
			// eslint-disable-next-line no-console
			console.error("[ploy.ts] Failed to store message:", error);
		}
	},

	workflows: {
		async data_processing({
			input,
			env,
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

			// Step 3: Store result in database
			await step.run("store", async () => {
				try {
					await env.DB.prepare(
						"INSERT INTO workflow_results (action, input_value, output_value, completed_at) VALUES (?, ?, ?, ?)",
					)
						.bind(
							input.action,
							input.value,
							processed.processedValue,
							new Date().toISOString(),
						)
						.run();
					steps.push("store");
				} catch (error) {
					// eslint-disable-next-line no-console
					console.error("[ploy.ts] Failed to store workflow result:", error);
					throw error;
				}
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
