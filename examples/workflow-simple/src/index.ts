export default {
	async fetch(request, env) {
		const url = new URL(request.url);

		if (url.pathname === "/trigger") {
			const orderInput = {
				orderId:
					url.searchParams.get("orderId") ?? `order-${String(Date.now())}`,
				customerId: url.searchParams.get("customerId") ?? "cust_demo_42",
				amount: Number(url.searchParams.get("amount") ?? "99.99"),
				priority: url.searchParams.get("priority") ?? "expedited",
			};
			const { executionId } = await env.ORDER_FLOW.trigger({
				orderId: orderInput.orderId,
				customerId: orderInput.customerId,
				amount: orderInput.amount,
				priority: orderInput.priority,
			});
			return Response.json({
				executionId,
				input: orderInput,
				note: "Open the workflow execution in the emulator dashboard to inspect per-step input/output snapshots.",
			});
		}

		if (url.pathname === "/trigger-failing") {
			const orderInput = {
				orderId:
					url.searchParams.get("orderId") ??
					`failed-order-${String(Date.now())}`,
				customerId: url.searchParams.get("customerId") ?? "cust_demo_42",
				amount: Number(url.searchParams.get("amount") ?? "99.99"),
				priority: url.searchParams.get("priority") ?? "overnight",
			};
			const { executionId } = await env.FAILING_FLOW.trigger({
				orderId: orderInput.orderId,
				customerId: orderInput.customerId,
				amount: orderInput.amount,
				priority: orderInput.priority,
			});
			return Response.json({
				executionId,
				input: orderInput,
				note: "This workflow always fails in the payment step after exhausting all retries, so you can inspect the final retry failure state in the workflow UI.",
			});
		}

		if (url.pathname.startsWith("/status/")) {
			const executionId = url.pathname.split("/status/")[1];
			const execution = await env.ORDER_FLOW.getExecution(executionId);
			return Response.json(execution);
		}

		if (url.pathname.startsWith("/status-failing/")) {
			const executionId = url.pathname.split("/status-failing/")[1];
			const execution = await env.FAILING_FLOW.getExecution(executionId);
			return Response.json(execution);
		}

		if (url.pathname.startsWith("/cancel/")) {
			const executionId = url.pathname.split("/cancel/")[1];
			await env.ORDER_FLOW.cancel(executionId);
			return Response.json({ cancelled: true });
		}

		if (url.pathname.startsWith("/cancel-failing/")) {
			const executionId = url.pathname.split("/cancel-failing/")[1];
			await env.FAILING_FLOW.cancel(executionId);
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

Override the trigger input to generate richer step snapshots:

\`\`\`bash
curl "${baseUrl}/trigger?orderId=demo-42&customerId=cust_vip&amount=149.5&priority=overnight"
\`\`\`

### GET /trigger-failing
Trigger a workflow that always fails after all retries in the payment step.

\`\`\`bash
curl ${baseUrl}/trigger-failing
\`\`\`

Override the trigger input for the failing workflow:

\`\`\`bash
curl "${baseUrl}/trigger-failing?orderId=fail-demo-42&customerId=cust_vip&amount=149.5&priority=overnight"
\`\`\`

### GET /status/:id
Get the status of a workflow execution.

\`\`\`bash
curl ${baseUrl}/status/<execution-id>
\`\`\`

### GET /status-failing/:id
Get the status of a failing workflow execution.

\`\`\`bash
curl ${baseUrl}/status-failing/<execution-id>
\`\`\`

### GET /cancel/:id
Cancel a running workflow execution.

\`\`\`bash
curl ${baseUrl}/cancel/<execution-id>
\`\`\`

### GET /cancel-failing/:id
Cancel a running failing workflow execution.

\`\`\`bash
curl ${baseUrl}/cancel-failing/<execution-id>
\`\`\`
`;
		return new Response(doc, {
			headers: { "Content-Type": "text/markdown" },
		});
	},

	workflows: {
		order_processing: {
			handler: async ({
				input,
				step,
			}: WorkflowContext<
				PloyEnv,
				{
					orderId: string;
					customerId: string;
					amount: number;
					priority: string;
				}
			>) => {
				const orderInput = input;
				// eslint-disable-next-line no-console
				console.debug("PLOY_WORKFLOW_DEBUG_TEST", {
					orderId: orderInput.orderId,
					workflow: "order_processing",
				});

				const validation = await step.run(
					"validate_order",
					() => {
						if (!orderInput.orderId) {
							throw new Error("Missing orderId");
						}
						if (!orderInput.customerId) {
							throw new Error("Missing customerId");
						}
						if (!Number.isFinite(orderInput.amount) || orderInput.amount <= 0) {
							throw new Error("Amount must be greater than zero");
						}
						return {
							valid: true,
							orderId: orderInput.orderId,
							customerId: orderInput.customerId,
							priority: orderInput.priority,
							amountCents: Math.round(orderInput.amount * 100),
						};
					},
					{
						input: {
							order: orderInput,
							checks: ["orderId", "customerId", "amount", "priority"],
						},
					},
				);

				const invoice = await step.run(
					"build_invoice",
					() => {
						return {
							invoiceId: `inv_${validation.orderId}`,
							customerId: validation.customerId,
							lineItems: [
								{
									sku: "demo-workflow",
									description: "Workflow showcase order",
									quantity: 1,
									amountCents: validation.amountCents,
								},
							],
							priority: validation.priority,
							totalCents: validation.amountCents,
						};
					},
					{
						input: {
							orderId: validation.orderId,
							customerId: validation.customerId,
							amountCents: validation.amountCents,
							priority: validation.priority,
						},
					},
				);

				let paymentAttempt = 0;
				const payment = await step.run(
					"charge_payment",
					() => {
						paymentAttempt += 1;
						if (paymentAttempt === 1) {
							throw new Error("Gateway timeout while reserving funds");
						}
						return {
							status: "paid",
							paymentId: `pay_${invoice.invoiceId}`,
							chargedCents: invoice.totalCents,
							attempt: paymentAttempt,
						};
					},
					{
						retries: 2,
						input: {
							invoiceId: invoice.invoiceId,
							customerId: invoice.customerId,
							totalCents: invoice.totalCents,
							priority: invoice.priority,
						},
					},
				);

				await step.sleep(150);

				const fulfillment = await step.run(
					"fulfill_order",
					() => {
						return {
							trackingNumber: `TRACK_${validation.orderId}`,
							carrier: validation.priority === "overnight" ? "DHL" : "UPS",
							shippedAt: new Date().toISOString(),
						};
					},
					{
						input: {
							orderId: validation.orderId,
							paymentId: payment.paymentId,
							priority: validation.priority,
						},
					},
				);

				return {
					orderId: validation.orderId,
					customerId: validation.customerId,
					invoiceId: invoice.invoiceId,
					paymentId: payment.paymentId,
					trackingNumber: fulfillment.trackingNumber,
					carrier: fulfillment.carrier,
				};
			},
		},
		order_processing_failure: {
			handler: async ({
				input,
				step,
			}: WorkflowContext<
				PloyEnv,
				{
					orderId: string;
					customerId: string;
					amount: number;
					priority: string;
				}
			>) => {
				const orderInput = input;
				// eslint-disable-next-line no-console
				console.debug("PLOY_WORKFLOW_DEBUG_TEST", {
					orderId: orderInput.orderId,
					workflow: "order_processing_failure",
				});

				const validation = await step.run(
					"validate_order",
					() => {
						if (!orderInput.orderId) {
							throw new Error("Missing orderId");
						}
						if (!orderInput.customerId) {
							throw new Error("Missing customerId");
						}
						return {
							orderId: orderInput.orderId,
							customerId: orderInput.customerId,
							amountCents: Math.round(orderInput.amount * 100),
							priority: orderInput.priority,
						};
					},
					{
						input: {
							order: orderInput,
							checks: ["orderId", "customerId", "amount", "priority"],
						},
					},
				);

				await step.run(
					"charge_payment",
					() => {
						throw new Error(
							`Card processor rejected charge for ${validation.orderId}: gateway permanently unavailable`,
						);
					},
					{
						retries: 3,
						input: {
							orderId: validation.orderId,
							customerId: validation.customerId,
							totalCents: validation.amountCents,
							priority: validation.priority,
							scenario: "always-fail-after-retries",
						},
					},
				);

				return {
					orderId: validation.orderId,
				};
			},
		},
	},
} satisfies Ploy;
