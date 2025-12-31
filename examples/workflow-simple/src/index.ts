/**
 * Workflow Simple Example
 *
 * Demonstrates using Ploy's workflow system for durable, multi-step processes.
 * Each step runs exactly once with automatic retries and state persistence.
 */

interface Env {
	WORKFLOW: {
		trigger: (
			workflowName: string,
			input?: unknown,
		) => Promise<{ executionId: string }>;
		getExecution: (executionId: string) => Promise<WorkflowExecution>;
		cancel: (executionId: string) => Promise<void>;
	};
}

interface WorkflowExecution {
	id: string;
	workflowName: string;
	status: "pending" | "running" | "completed" | "failed" | "cancelled";
	input: unknown;
	output: unknown | null;
	error: string | null;
}

type StepFunction<T> = (name: string, fn: () => T | Promise<T>) => Promise<T>;

interface WorkflowContext<TInput = unknown> {
	step: StepFunction<unknown>;
	input: TInput;
	env: Env;
}

// Order processing workflow input
interface OrderInput {
	orderId: string;
	customerId: string;
	items: Array<{ productId: string; quantity: number; price: number }>;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/order" && request.method === "POST") {
			// Trigger the order processing workflow
			const order = (await request.json()) as OrderInput;
			const result = await env.WORKFLOW.trigger("orderProcessing", order);
			return Response.json({
				success: true,
				executionId: result.executionId,
				message: "Order processing started",
			});
		}

		if (url.pathname.startsWith("/status/")) {
			// Check workflow execution status
			const executionId = url.pathname.split("/status/")[1];
			const execution = await env.WORKFLOW.getExecution(executionId);
			return Response.json(execution);
		}

		if (url.pathname.startsWith("/cancel/") && request.method === "POST") {
			// Cancel a workflow execution
			const executionId = url.pathname.split("/cancel/")[1];
			await env.WORKFLOW.cancel(executionId);
			return Response.json({ success: true, message: "Workflow cancelled" });
		}

		return Response.json({
			endpoints: {
				"POST /order": "Start order processing workflow",
				"GET /status/:executionId": "Get workflow execution status",
				"POST /cancel/:executionId": "Cancel a workflow execution",
			},
			example: {
				order: {
					orderId: "ORD-123",
					customerId: "CUST-456",
					items: [{ productId: "PROD-789", quantity: 2, price: 29.99 }],
				},
			},
		});
	},

	// Workflow definitions using the step-based API
	workflows: {
		// Order processing workflow with multiple durable steps
		async orderProcessing(ctx: WorkflowContext<OrderInput>) {
			const { step, input } = ctx;

			// Step 1: Validate the order
			const validation = await step("validate", async () => {
				// Validate order has required fields
				if (!input.orderId || !input.customerId || !input.items?.length) {
					throw new Error("Invalid order: missing required fields");
				}
				const total = input.items.reduce(
					(sum, item) => sum + item.price * item.quantity,
					0,
				);
				return {
					valid: true,
					orderId: input.orderId,
					total,
				};
			});

			// Step 2: Charge the customer
			const payment = await step("charge", async () => {
				// Simulate payment processing
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 100);
				});
				return {
					paymentId: `PAY-${Date.now()}`,
					amount: validation.total,
					status: "completed",
				};
			});

			// Step 3: Reserve inventory
			const inventory = await step("reserveInventory", async () => {
				// Reserve inventory for each item
				const reservations = input.items.map((item) => ({
					productId: item.productId,
					quantity: item.quantity,
					reservationId: `RES-${item.productId}-${Date.now()}`,
				}));
				return { reservations };
			});

			// Step 4: Fulfill the order
			const fulfillment = await step("fulfill", async () => {
				// Simulate order fulfillment
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 100);
				});
				return {
					trackingNumber: `TRACK-${Date.now()}`,
					estimatedDelivery: new Date(
						Date.now() + 3 * 24 * 60 * 60 * 1000,
					).toISOString(),
					status: "shipped",
				};
			});

			// Step 5: Send confirmation
			await step("sendConfirmation", async () => {
				// Send email/notification to customer
				return {
					notificationSent: true,
					channel: "email",
				};
			});

			// Return final workflow result
			return {
				orderId: input.orderId,
				paymentId: payment.paymentId,
				trackingNumber: fulfillment.trackingNumber,
				estimatedDelivery: fulfillment.estimatedDelivery,
				reservations: inventory.reservations,
			};
		},
	},
};
