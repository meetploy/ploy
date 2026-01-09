import { serve } from "@hono/node-server";
import { Decimal } from "decimal.js";
import { eq } from "drizzle-orm";
import { Hono } from "hono";

import {
	db,
	MessageStatus,
	tables,
	WorkflowExecutionStatus,
	WorkflowStepExecutionStatus,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

// Queue pricing constants
const QUEUE_MESSAGE_RATE = new Decimal("0.000001"); // $1 / 1M messages
const WORKFLOW_EXECUTION_RATE = new Decimal("0.00001"); // $10 / 1M executions

function calculateQueuePrice(messageCount: number): string {
	return QUEUE_MESSAGE_RATE.mul(messageCount).toString();
}

function calculateWorkflowPrice(executionCount: number): string {
	return WORKFLOW_EXECUTION_RATE.mul(executionCount).toString();
}

function generateIdempotencyKey(executionId: string, stepName: string): string {
	return `${executionId}:${stepName}`;
}

// Queue message request types
interface SendMessageRequest {
	queueId: string;
	organizationId: string;
	sourceProjectId?: string;
	deploymentHost?: string;
	payload: unknown;
	delaySeconds?: number;
}

interface BatchSendRequest {
	queueId: string;
	organizationId: string;
	sourceProjectId?: string;
	deploymentHost?: string;
	messages: Array<{
		payload: unknown;
		delaySeconds?: number;
	}>;
}

interface AckMessageRequest {
	messageId: string;
	deliveryId: string;
}

interface ReceiveMessagesRequest {
	queueId: string;
	deploymentId?: string;
	maxMessages?: number;
	visibilityTimeoutSeconds?: number;
}

// Workflow request types
interface TriggerWorkflowRequest {
	workflowId: string;
	organizationId: string;
	sourceProjectId?: string;
	workflowName: string;
	input: unknown;
	deploymentHost?: string;
}

interface CompleteStepRequest {
	executionId: string;
	stepName: string;
	output: unknown;
	durationMs?: number;
}

interface FailStepRequest {
	executionId: string;
	stepName: string;
	error: string;
	durationMs?: number;
}

interface GetExecutionRequest {
	executionId: string;
}

// Logging helpers
async function logQueueUsage(
	organizationId: string,
	queueId: string,
	messageCount: number,
	metadata?: Record<string, unknown>,
): Promise<void> {
	try {
		const price = calculateQueuePrice(messageCount);
		await db.insert(tables.queueUsageLog).values({
			organizationId,
			queueId,
			messageCount,
			price,
			metadata,
		});
	} catch (error) {
		logger.warn("Failed to log queue usage", {
			organizationId,
			queueId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

async function logWorkflowUsage(
	organizationId: string,
	workflowId: string,
	executionCount: number,
	stepCount: number,
	metadata?: Record<string, unknown>,
): Promise<void> {
	try {
		const price = calculateWorkflowPrice(executionCount);
		await db.insert(tables.workflowUsageLog).values({
			organizationId,
			workflowId,
			executionCount,
			stepCount,
			price,
			metadata,
		});
	} catch (error) {
		logger.warn("Failed to log workflow usage", {
			organizationId,
			workflowId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

const app = new Hono();

// Health check
app.get("/", (c) => c.text("Queue Service OK"));

// =======================
// Queue Message Operations
// =======================

// Send a single message to a queue
app.post("/queue/send", async (c) => {
	try {
		const req: SendMessageRequest = await c.req.json();

		const visibleAt = req.delaySeconds
			? new Date(Date.now() + req.delaySeconds * 1000)
			: new Date();

		const [message] = await db
			.insert(tables.queueMessage)
			.values({
				queueId: req.queueId,
				sourceProjectId: req.sourceProjectId,
				deploymentHost: req.deploymentHost,
				payload: req.payload,
				status: MessageStatus.PENDING,
				visibleAt,
				attempt: 0,
			})
			.returning();

		await logQueueUsage(req.organizationId, req.queueId, 1, {
			operation: "send",
		});

		return c.json({
			success: true,
			messageId: message.id,
		});
	} catch (error) {
		logger.error("Failed to send message", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// Send multiple messages to a queue
app.post("/queue/batch-send", async (c) => {
	try {
		const req: BatchSendRequest = await c.req.json();

		const messagesToInsert = req.messages.map((msg) => ({
			queueId: req.queueId,
			sourceProjectId: req.sourceProjectId,
			deploymentHost: req.deploymentHost,
			payload: msg.payload,
			status: MessageStatus.PENDING as const,
			visibleAt: msg.delaySeconds
				? new Date(Date.now() + msg.delaySeconds * 1000)
				: new Date(),
			attempt: 0,
		}));

		const messages = await db
			.insert(tables.queueMessage)
			.values(messagesToInsert)
			.returning();

		await logQueueUsage(req.organizationId, req.queueId, messages.length, {
			operation: "batch-send",
		});

		return c.json({
			success: true,
			messageIds: messages.map((m) => m.id),
		});
	} catch (error) {
		logger.error("Failed to batch send messages", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// Receive messages from a queue (for processing)
app.post("/queue/receive", async (c) => {
	try {
		const req: ReceiveMessagesRequest = await c.req.json();
		const maxMessages = Math.min(req.maxMessages || 1, 100);
		const visibilityTimeout = (req.visibilityTimeoutSeconds || 30) * 1000;

		// Find available messages
		const messages = await db.query.queueMessage.findMany({
			where: {
				queueId: req.queueId,
				status: MessageStatus.PENDING,
				visibleAt: { lte: new Date() },
			},
			limit: maxMessages,
			orderBy: (qm, { asc }) => asc(qm.createdAt),
		});

		if (messages.length === 0) {
			return c.json({ success: true, messages: [] });
		}

		// Create deliveries and update message status
		const deliveries = [];
		for (const message of messages) {
			const visibleUntil = new Date(Date.now() + visibilityTimeout);

			// Update message status to processing
			await db
				.update(tables.queueMessage)
				.set({
					status: MessageStatus.PROCESSING,
					attempt: message.attempt + 1,
					visibleAt: visibleUntil,
				})
				.where(eq(tables.queueMessage.id, message.id));

			// Create delivery record
			const [delivery] = await db
				.insert(tables.queueMessageDelivery)
				.values({
					messageId: message.id,
					deploymentId: req.deploymentId,
					attempt: message.attempt + 1,
				})
				.returning();

			deliveries.push({
				messageId: message.id,
				deliveryId: delivery.id,
				payload: message.payload,
				attempt: message.attempt + 1,
			});
		}

		return c.json({
			success: true,
			messages: deliveries,
		});
	} catch (error) {
		logger.error("Failed to receive messages", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// Acknowledge message (successfully processed)
app.post("/queue/ack", async (c) => {
	try {
		const req: AckMessageRequest & { durationMs?: number } = await c.req.json();

		// Update delivery record
		await db
			.update(tables.queueMessageDelivery)
			.set({
				success: true,
				durationMs: req.durationMs,
			})
			.where(eq(tables.queueMessageDelivery.id, req.deliveryId));

		// Mark message as acknowledged
		await db
			.update(tables.queueMessage)
			.set({
				status: MessageStatus.ACKNOWLEDGED,
				acknowledgedAt: new Date(),
			})
			.where(eq(tables.queueMessage.id, req.messageId));

		return c.json({ success: true });
	} catch (error) {
		logger.error("Failed to acknowledge message", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// Retry message (failed processing, put back in queue)
app.post("/queue/retry", async (c) => {
	try {
		const req: AckMessageRequest & { error?: string; durationMs?: number } =
			await c.req.json();

		const message = await db.query.queueMessage.findFirst({
			where: { id: req.messageId },
			with: { queue: true },
		});

		if (!message) {
			return c.json({ success: false, error: "Message not found" }, 404);
		}

		// Update delivery record
		await db
			.update(tables.queueMessageDelivery)
			.set({
				success: false,
				errorMessage: req.error,
				durationMs: req.durationMs,
			})
			.where(eq(tables.queueMessageDelivery.id, req.deliveryId));

		const maxAttempts = message.queue?.maxAttempts || 3;

		if (message.attempt >= maxAttempts) {
			// Move to dead letter
			await db
				.update(tables.queueMessage)
				.set({
					status: MessageStatus.DEAD_LETTER,
					lastError: req.error,
					deadLetteredAt: new Date(),
				})
				.where(eq(tables.queueMessage.id, req.messageId));
		} else {
			// Put back in queue with backoff delay
			const backoffMs = Math.min(1000 * Math.pow(2, message.attempt), 300000);
			await db
				.update(tables.queueMessage)
				.set({
					status: MessageStatus.PENDING,
					lastError: req.error,
					visibleAt: new Date(Date.now() + backoffMs),
				})
				.where(eq(tables.queueMessage.id, req.messageId));
		}

		return c.json({ success: true });
	} catch (error) {
		logger.error("Failed to retry message", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// =======================
// Workflow Operations
// =======================

// Trigger a new workflow execution
app.post("/workflow/trigger", async (c) => {
	try {
		const req: TriggerWorkflowRequest = await c.req.json();

		const [execution] = await db
			.insert(tables.workflowExecution)
			.values({
				workflowId: req.workflowId,
				sourceProjectId: req.sourceProjectId,
				workflowName: req.workflowName,
				deploymentHost: req.deploymentHost,
				input: req.input,
				status: WorkflowExecutionStatus.PENDING,
			})
			.returning();

		await logWorkflowUsage(req.organizationId, req.workflowId, 1, 0, {
			operation: "trigger",
			workflowName: req.workflowName,
		});

		return c.json({
			success: true,
			executionId: execution.id,
		});
	} catch (error) {
		logger.error("Failed to trigger workflow", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// Get workflow execution status
app.post("/workflow/status", async (c) => {
	try {
		const req: GetExecutionRequest = await c.req.json();

		const execution = await db.query.workflowExecution.findFirst({
			where: { id: req.executionId },
			with: {
				stepExecutions: {
					orderBy: (s, { asc }) => asc(s.stepIndex),
				},
			},
		});

		if (!execution) {
			return c.json({ success: false, error: "Execution not found" }, 404);
		}

		return c.json({
			success: true,
			execution: {
				id: execution.id,
				workflowName: execution.workflowName,
				status: execution.status,
				input: execution.input,
				output: execution.output,
				error: execution.errorMessage,
				startedAt: execution.startedAt,
				completedAt: execution.completedAt,
				steps: execution.stepExecutions.map((s) => ({
					stepName: s.stepName,
					stepIndex: s.stepIndex,
					status: s.status,
					output: s.output,
					error: s.errorMessage,
					durationMs: s.durationMs,
				})),
			},
		});
	} catch (error) {
		logger.error("Failed to get workflow status", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// Start a step (called by handler runtime)
app.post("/workflow/step/start", async (c) => {
	try {
		const req: { executionId: string; stepName: string; stepIndex: number } =
			await c.req.json();

		const idempotencyKey = generateIdempotencyKey(
			req.executionId,
			req.stepName,
		);

		// Check if step already exists (idempotency)
		const existingStep = await db.query.workflowStepExecution.findFirst({
			where: {
				idempotencyKey,
			},
		});

		if (existingStep) {
			// Return existing step state for idempotency
			return c.json({
				success: true,
				stepId: existingStep.id,
				status: existingStep.status,
				output: existingStep.output,
				alreadyCompleted:
					existingStep.status === WorkflowStepExecutionStatus.COMPLETED,
			});
		}

		// Update execution to running if not already
		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.RUNNING,
				startedAt: new Date(),
			})
			.where(eq(tables.workflowExecution.id, req.executionId));

		// Create step record
		const [step] = await db
			.insert(tables.workflowStepExecution)
			.values({
				workflowExecutionId: req.executionId,
				stepName: req.stepName,
				stepIndex: req.stepIndex,
				status: WorkflowStepExecutionStatus.RUNNING,
				idempotencyKey,
			})
			.returning();

		return c.json({
			success: true,
			stepId: step.id,
			status: step.status,
			alreadyCompleted: false,
		});
	} catch (error) {
		logger.error("Failed to start step", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// Complete a step
app.post("/workflow/step/complete", async (c) => {
	try {
		const req: CompleteStepRequest = await c.req.json();

		const idempotencyKey = generateIdempotencyKey(
			req.executionId,
			req.stepName,
		);

		await db
			.update(tables.workflowStepExecution)
			.set({
				status: WorkflowStepExecutionStatus.COMPLETED,
				output: req.output,
				durationMs: req.durationMs,
			})
			.where(eq(tables.workflowStepExecution.idempotencyKey, idempotencyKey));

		return c.json({ success: true });
	} catch (error) {
		logger.error("Failed to complete step", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// Fail a step
app.post("/workflow/step/fail", async (c) => {
	try {
		const req: FailStepRequest = await c.req.json();

		const idempotencyKey = generateIdempotencyKey(
			req.executionId,
			req.stepName,
		);

		await db
			.update(tables.workflowStepExecution)
			.set({
				status: WorkflowStepExecutionStatus.FAILED,
				errorMessage: req.error,
				durationMs: req.durationMs,
			})
			.where(eq(tables.workflowStepExecution.idempotencyKey, idempotencyKey));

		return c.json({ success: true });
	} catch (error) {
		logger.error("Failed to fail step", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// Complete workflow execution
app.post("/workflow/complete", async (c) => {
	try {
		const req: { executionId: string; output: unknown } = await c.req.json();

		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.COMPLETED,
				output: req.output,
				completedAt: new Date(),
			})
			.where(eq(tables.workflowExecution.id, req.executionId));

		return c.json({ success: true });
	} catch (error) {
		logger.error("Failed to complete workflow", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// Fail workflow execution
app.post("/workflow/fail", async (c) => {
	try {
		const req: { executionId: string; error: string } = await c.req.json();

		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.FAILED,
				errorMessage: req.error,
				completedAt: new Date(),
			})
			.where(eq(tables.workflowExecution.id, req.executionId));

		return c.json({ success: true });
	} catch (error) {
		logger.error("Failed to fail workflow", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// Cancel workflow execution
app.post("/workflow/cancel", async (c) => {
	try {
		const req: { executionId: string } = await c.req.json();

		const execution = await db.query.workflowExecution.findFirst({
			where: { id: req.executionId },
		});

		if (!execution) {
			return c.json({ success: false, error: "Execution not found" }, 404);
		}

		if (
			execution.status === WorkflowExecutionStatus.COMPLETED ||
			execution.status === WorkflowExecutionStatus.FAILED
		) {
			return c.json({
				success: false,
				error: "Cannot cancel completed or failed workflow",
			});
		}

		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.CANCELLED,
				completedAt: new Date(),
			})
			.where(eq(tables.workflowExecution.id, req.executionId));

		return c.json({ success: true });
	} catch (error) {
		logger.error("Failed to cancel workflow", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			500,
		);
	}
});

// =======================
// Workflow Execution Polling
// =======================

const HANDLER_URL = process.env.HANDLER_URL || "http://localhost:8080";
const WORKFLOW_POLL_INTERVAL =
	Number(process.env.WORKFLOW_POLL_INTERVAL) || 1000;

async function processWorkflowExecution(
	execution: typeof tables.workflowExecution.$inferSelect,
): Promise<void> {
	if (!execution.deploymentHost) {
		logger.warn("Workflow execution missing deploymentHost, skipping", {
			executionId: execution.id,
		});
		// Mark as failed since we can't execute it
		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.FAILED,
				errorMessage: "Missing deployment host",
				completedAt: new Date(),
			})
			.where(eq(tables.workflowExecution.id, execution.id));
		return;
	}

	try {
		// Mark as running
		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.RUNNING,
				startedAt: new Date(),
			})
			.where(eq(tables.workflowExecution.id, execution.id));

		// Call the handler to execute the workflow
		// Note: We use X-Ploy-Host instead of Host header because Node.js fetch
		// may not allow setting the Host header directly
		const response = await fetch(`${HANDLER_URL}/_ploy/workflow/execute`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Ploy-Workflow-Execute": execution.id,
				"X-Ploy-Workflow-Name": execution.workflowName,
				"X-Ploy-Host": execution.deploymentHost,
			},
			body: JSON.stringify({ input: execution.input }),
		});

		if (!response.ok) {
			const errorText = await response.text();
			throw new Error(`Handler returned ${response.status}: ${errorText}`);
		}

		const result = await response.json();
		if (!result.success) {
			throw new Error(result.error || "Workflow execution failed");
		}

		logger.info("Workflow execution completed", {
			executionId: execution.id,
			workflowName: execution.workflowName,
		});
	} catch (error) {
		logger.error("Workflow execution error", {
			executionId: execution.id,
			error: error instanceof Error ? error.message : String(error),
		});
		// The workflow runtime should have already marked it as failed
		// But let's ensure it's marked if there was a network error
		await db
			.update(tables.workflowExecution)
			.set({
				status: WorkflowExecutionStatus.FAILED,
				errorMessage: error instanceof Error ? error.message : String(error),
				completedAt: new Date(),
			})
			.where(eq(tables.workflowExecution.id, execution.id));
	}
}

async function pollWorkflowExecutions(): Promise<void> {
	try {
		// Find pending workflow executions
		const pendingExecutions = await db.query.workflowExecution.findMany({
			where: { status: WorkflowExecutionStatus.PENDING },
			limit: 10,
			orderBy: (t, { asc }) => asc(t.createdAt),
		});

		for (const execution of pendingExecutions) {
			// Process each execution (don't await to allow parallel processing)
			processWorkflowExecution(execution).catch((error) => {
				logger.error("Unexpected error processing workflow", {
					executionId: execution.id,
					error: error instanceof Error ? error.message : String(error),
				});
			});
		}
	} catch (error) {
		logger.error("Error polling workflow executions", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

// Start workflow polling
setInterval(pollWorkflowExecutions, WORKFLOW_POLL_INTERVAL);
logger.info("Workflow polling started", { intervalMs: WORKFLOW_POLL_INTERVAL });

// =======================
// Queue Message Polling
// =======================

const QUEUE_POLL_INTERVAL = Number(process.env.QUEUE_POLL_INTERVAL) || 1000;

async function processQueueMessage(
	message: typeof tables.queueMessage.$inferSelect & {
		queue: typeof tables.queue.$inferSelect | null;
	},
): Promise<void> {
	if (!message.deploymentHost) {
		logger.warn("Queue message missing deploymentHost, skipping", {
			messageId: message.id,
		});
		// Mark as dead-lettered since we can't process it
		await db
			.update(tables.queueMessage)
			.set({
				status: MessageStatus.DEAD_LETTER,
				deadLetteredAt: new Date(),
				lastError: "Missing deployment host",
			})
			.where(eq(tables.queueMessage.id, message.id));
		return;
	}

	const maxAttempts = message.queue?.maxAttempts ?? 3;

	try {
		// Mark as processing by incrementing attempt and setting visibility in future
		const newAttempt = message.attempt + 1;
		const visibilityTimeout = 30000; // 30 seconds
		await db
			.update(tables.queueMessage)
			.set({
				status: MessageStatus.PROCESSING,
				attempt: newAttempt,
				visibleAt: new Date(Date.now() + visibilityTimeout),
			})
			.where(eq(tables.queueMessage.id, message.id));

		// Call the handler to deliver the message
		const response = await fetch(`${HANDLER_URL}/_ploy/queue/message`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Ploy-Queue-Message": message.id,
				"X-Ploy-Queue-Name": message.queue?.name || "",
				"X-Ploy-Host": message.deploymentHost,
			},
			body: JSON.stringify({
				payload: message.payload,
				attempt: newAttempt,
				timestamp: message.createdAt.toISOString(),
			}),
		});

		if (!response.ok) {
			const errorText = await response.text();
			throw new Error(`Handler returned ${response.status}: ${errorText}`);
		}

		const result = await response.json();
		if (!result.success) {
			throw new Error(result.error || "Message processing failed");
		}

		// Message processed successfully - mark as acknowledged
		await db
			.update(tables.queueMessage)
			.set({
				status: MessageStatus.ACKNOWLEDGED,
				acknowledgedAt: new Date(),
			})
			.where(eq(tables.queueMessage.id, message.id));

		logger.info("Queue message processed", {
			messageId: message.id,
			queueName: message.queue?.name,
		});
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		logger.error("Queue message processing error", {
			messageId: message.id,
			error: errorMessage,
		});

		// Check if we should retry or dead-letter
		const currentAttempt = message.attempt + 1;
		if (currentAttempt >= maxAttempts) {
			// Max attempts reached - dead letter
			await db
				.update(tables.queueMessage)
				.set({
					status: MessageStatus.DEAD_LETTER,
					deadLetteredAt: new Date(),
					lastError: errorMessage,
				})
				.where(eq(tables.queueMessage.id, message.id));
		} else {
			// Retry with exponential backoff
			const backoffMs = Math.min(1000 * Math.pow(2, currentAttempt - 1), 60000);
			await db
				.update(tables.queueMessage)
				.set({
					status: MessageStatus.PENDING,
					visibleAt: new Date(Date.now() + backoffMs),
					lastError: errorMessage,
				})
				.where(eq(tables.queueMessage.id, message.id));
		}
	}
}

async function pollQueueMessages(): Promise<void> {
	try {
		// Find pending queue messages that are visible
		const pendingMessages = await db.query.queueMessage.findMany({
			where: {
				status: MessageStatus.PENDING,
				visibleAt: { lte: new Date() },
			},
			with: {
				queue: true,
			},
			limit: 10,
			orderBy: (t, { asc }) => asc(t.visibleAt),
		});

		for (const message of pendingMessages) {
			// Process each message (don't await to allow parallel processing)
			processQueueMessage(message).catch((error) => {
				logger.error("Unexpected error processing queue message", {
					messageId: message.id,
					error: error instanceof Error ? error.message : String(error),
				});
			});
		}
	} catch (error) {
		logger.error("Error polling queue messages", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

// Start queue message polling
setInterval(pollQueueMessages, QUEUE_POLL_INTERVAL);
logger.info("Queue message polling started", {
	intervalMs: QUEUE_POLL_INTERVAL,
});

const port = Number(process.env.PORT) || 4005;
logger.info("Queue service starting", { port });

serve({
	port,
	fetch: app.fetch,
});
