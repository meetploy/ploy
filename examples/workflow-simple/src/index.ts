interface WorkflowExecution {
	id: string;
	status: "pending" | "running" | "completed" | "failed" | "cancelled";
	input?: unknown;
	output?: unknown;
	errorMessage?: string;
	startedAt?: string;
	completedAt?: string;
}

interface WorkflowBinding {
	trigger: (input?: unknown) => Promise<{ executionId: string }>;
	getExecution: (id: string) => Promise<WorkflowExecution>;
	cancel: (id: string) => Promise<void>;
}

interface Step {
	run: <T>(
		name: string,
		fn: () => T | Promise<T>,
		opts?: { retries?: number },
	) => Promise<T>;
	sleep: (ms: number) => Promise<void>;
}

interface WorkflowContext {
	input: unknown;
	env: Env;
	step: Step;
}

interface Env {
	ORDER_FLOW: WorkflowBinding;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/trigger") {
			const { executionId } = await env.ORDER_FLOW.trigger({
				orderId: "test-123",
				amount: 99.99,
			});
			return Response.json({ executionId });
		}

		if (url.pathname.startsWith("/status/")) {
			const executionId = url.pathname.split("/status/")[1];
			const execution = await env.ORDER_FLOW.getExecution(executionId);
			return Response.json(execution);
		}

		if (url.pathname.startsWith("/cancel/")) {
			const executionId = url.pathname.split("/cancel/")[1];
			await env.ORDER_FLOW.cancel(executionId);
			return Response.json({ cancelled: true });
		}

		const baseUrl = new URL(request.url).origin;
		const doc = `# Workflow Simple Example

## Available Routes

### GET /trigger
Trigger a new order processing workflow.

\`\`\`bash
curl ${baseUrl}/trigger
\`\`\`

### GET /status/:id
Get the status of a workflow execution.

\`\`\`bash
curl ${baseUrl}/status/<execution-id>
\`\`\`

### GET /cancel/:id
Cancel a running workflow execution.

\`\`\`bash
curl ${baseUrl}/cancel/<execution-id>
\`\`\`
`;
		return new Response(doc, {
			headers: { "Content-Type": "text/markdown" },
		});
	},

	workflows: {
		async order_processing({ input, step }: WorkflowContext) {
			const orderInput = input as { orderId: string; amount: number };

			// Step 1: Validate order
			const validation = await step.run("validate", async () => {
				if (!orderInput.orderId) {
					throw new Error("Missing orderId");
				}
				return { valid: true, orderId: orderInput.orderId };
			});

			// Step 2: Process payment with retry logic
			let payment: { status: string; paymentId: string } | undefined;
			for (let attempt = 0; attempt < 3; attempt++) {
				payment = await step.run(`charge_attempt_${attempt}`, async () => {
					// Simulate payment processing
					return {
						status: attempt >= 1 ? "paid" : "retry",
						paymentId: `pay_${Date.now()}`,
					};
				});

				if (payment.status === "paid") {
					break;
				}
				await step.sleep(100); // Short sleep for testing
			}

			if (!payment || payment.status !== "paid") {
				throw new Error("Payment failed after retries");
			}

			// Step 3: Fulfill order
			const fulfillment = await step.run("fulfill", async () => {
				return {
					trackingNumber: `TRACK_${Date.now()}`,
					shippedAt: new Date().toISOString(),
				};
			});

			return {
				orderId: validation.orderId,
				paymentId: payment.paymentId,
				trackingNumber: fulfillment.trackingNumber,
			};
		},
	},
};
