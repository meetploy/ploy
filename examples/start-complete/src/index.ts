import { ploy, withDrizzle, cors, logger, z } from "@meetploy/start";

import type { Env } from "./env.js";
import * as schema from "./schema.js";

// Build the worker using Ploy Start framework
const worker = ploy<Env>()
	// Add middleware
	.use(cors())
	.use(logger())

	// Add Drizzle ORM state
	.state(withDrizzle("DB", schema))

	// Enable OpenAPI documentation
	.openapi({
		path: "/docs",
		info: {
			title: "Ploy Start Complete Example",
			version: "1.0.0",
			description: "A complete example demonstrating all Ploy Start features",
		},
	})

	// HTTP Routes
	.get(
		"/",
		{
			response: z.object({
				message: z.string(),
				features: z.array(z.string()),
			}),
		},
		async () => {
			return {
				message: "Welcome to Ploy Start Complete Example",
				features: [
					"HTTP routing with Zod validation",
					"Drizzle ORM integration",
					"Queue handlers",
					"Workflow handlers",
					"OpenAPI documentation",
					"Built-in middleware (CORS, Logger)",
				],
			};
		},
	)

	// Database initialization
	.get(
		"/init",
		{
			response: z.object({
				success: z.boolean(),
				message: z.string(),
			}),
		},
		async (ctx) => {
			await ctx.env.DB.exec(`
				CREATE TABLE IF NOT EXISTS users (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					name TEXT NOT NULL,
					email TEXT UNIQUE NOT NULL,
					created_at INTEGER
				)
			`);
			await ctx.env.DB.exec(`
				CREATE TABLE IF NOT EXISTS orders (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					user_id INTEGER NOT NULL,
					amount INTEGER NOT NULL,
					status TEXT NOT NULL DEFAULT 'pending',
					created_at INTEGER
				)
			`);
			return { success: true, message: "Database initialized" };
		},
	)

	// User routes
	.post(
		"/users",
		{
			body: z.object({
				name: z.string(),
				email: z.string().email(),
			}),
			response: z.object({
				success: z.boolean(),
				user: z.object({
					id: z.number(),
					name: z.string(),
					email: z.string(),
				}),
			}),
		},
		async (ctx) => {
			const { name, email } = ctx.body;

			await ctx.env.DB.prepare(
				"INSERT OR REPLACE INTO users (name, email) VALUES (?, ?)",
			)
				.bind(name, email)
				.run();

			const result = await ctx.env.DB.prepare(
				"SELECT id, name, email FROM users WHERE email = ?",
			)
				.bind(email)
				.first<{ id: number; name: string; email: string }>();

			return {
				success: true,
				user: {
					id: result!.id,
					name: result!.name,
					email: result!.email,
				},
			};
		},
	)

	.get(
		"/users",
		{
			response: z.object({
				users: z.array(
					z.object({
						id: z.number(),
						name: z.string(),
						email: z.string(),
					}),
				),
				count: z.number(),
			}),
		},
		async (ctx) => {
			const allUsers = await ctx.env.DB.prepare(
				"SELECT id, name, email FROM users",
			).all<{ id: number; name: string; email: string }>();
			return {
				users: allUsers.results.map((u) => ({
					id: u.id,
					name: u.name,
					email: u.email,
				})),
				count: allUsers.results.length,
			};
		},
	)

	.get(
		"/users/:id",
		{
			params: z.object({
				id: z.string(),
			}),
			response: z.object({
				user: z
					.object({
						id: z.number(),
						name: z.string(),
						email: z.string(),
					})
					.nullable(),
			}),
		},
		async (ctx) => {
			const userId = parseInt(ctx.params.id, 10);
			const user = await ctx.env.DB.prepare(
				"SELECT id, name, email FROM users WHERE id = ?",
			)
				.bind(userId)
				.first<{ id: number; name: string; email: string }>();

			return {
				user: user
					? { id: user.id, name: user.name, email: user.email }
					: null,
			};
		},
	)

	// Queue routes
	.get(
		"/queue/send",
		{
			response: z.object({
				messageId: z.string(),
			}),
		},
		async (ctx) => {
			const { messageId } = await ctx.env.TASKS.send({
				task: "process",
				timestamp: Date.now(),
			});
			return { messageId };
		},
	)

	.get(
		"/queue/send-delayed",
		{
			response: z.object({
				messageId: z.string(),
			}),
		},
		async (ctx) => {
			const { messageId } = await ctx.env.TASKS.send(
				{ task: "delayed" },
				{ delaySeconds: 5 },
			);
			return { messageId };
		},
	)

	.get(
		"/queue/batch",
		{
			response: z.object({
				messageIds: z.array(z.string()),
			}),
		},
		async (ctx) => {
			const { messageIds } = await ctx.env.TASKS.sendBatch([
				{ payload: { task: "batch-1" } },
				{ payload: { task: "batch-2" } },
				{ payload: { task: "batch-3" } },
			]);
			return { messageIds };
		},
	)

	// Workflow routes
	.get(
		"/workflow/trigger",
		{
			response: z.object({
				executionId: z.string(),
			}),
		},
		async (ctx) => {
			const { executionId } = await ctx.env.ORDER_FLOW.trigger({
				orderId: "order-123",
				amount: 99.99,
			});
			return { executionId };
		},
	)

	.get(
		"/workflow/status/:id",
		{
			params: z.object({
				id: z.string(),
			}),
			response: z.object({
				execution: z.unknown(),
			}),
		},
		async (ctx) => {
			const execution = await ctx.env.ORDER_FLOW.getExecution(ctx.params.id);
			return { execution };
		},
	)

	// Queue handler
	.queue(
		"TASKS",
		{
			payload: z.object({
				task: z.string(),
				timestamp: z.number().optional(),
			}),
		},
		async (ctx) => {
			// eslint-disable-next-line no-console
			console.log("Processing queue message:", {
				id: ctx.message.id,
				queue: ctx.message.queueName,
				payload: ctx.message.payload,
				attempt: ctx.message.attempt,
			});
			ctx.ack();
		},
	)

	// Workflow handler
	.workflow(
		"order_processing",
		{
			input: z.object({
				orderId: z.string(),
				amount: z.number(),
			}),
			output: z.object({
				orderId: z.string(),
				paymentId: z.string(),
				trackingNumber: z.string(),
			}),
		},
		async (ctx) => {
			// Step 1: Validate order
			const validation = await ctx.step.run("validate", async () => {
				if (!ctx.input.orderId) {
					throw new Error("Missing orderId");
				}
				return { valid: true, orderId: ctx.input.orderId };
			});

			// Step 2: Process payment with retry logic
			let payment: { status: string; paymentId: string } | undefined;
			for (let attempt = 0; attempt < 3; attempt++) {
				payment = await ctx.step.run(`charge_attempt_${attempt}`, async () => {
					return {
						status: attempt >= 1 ? "paid" : "retry",
						paymentId: `pay_${Date.now()}`,
					};
				});

				if (payment.status === "paid") {
					break;
				}
				await ctx.step.sleep(100);
			}

			if (!payment || payment.status !== "paid") {
				throw new Error("Payment failed after retries");
			}

			// Step 3: Fulfill order
			const fulfillment = await ctx.step.run("fulfill", async () => {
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
	)

	// Build the worker export
	.build();

export default worker;
