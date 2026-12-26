import { randomUUID } from "node:crypto";

import { Decimal } from "decimal.js";
import { eq, and } from "drizzle-orm";
import { Hono } from "hono";

import { recordQueueOutcome } from "@/operation-outcomes.js";

import { db, MessageStatus, RequestLogs, tables } from "@meetploy/db";
import { logger, requestLogMode } from "@meetploy/logger";
import { fullHour } from "@meetploy/shared";

// Queue pricing constants
const QUEUE_MESSAGE_RATE = new Decimal("0.000001"); // $1 / 1M messages

function calculateQueuePrice(messageCount: number): string {
	return QUEUE_MESSAGE_RATE.mul(messageCount).toString();
}

// Queue message request types
interface SendMessageRequest {
	queueId: string;
	organizationId: string;
	sourceProjectId?: string;
	sourceDeploymentId?: string;
	deploymentHost?: string;
	payload: unknown;
	delaySeconds?: number;
}

interface BatchSendRequest {
	queueId: string;
	organizationId: string;
	sourceProjectId?: string;
	sourceDeploymentId?: string;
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

async function logQueueUsage(
	organizationId: string,
	queueId: string,
	messageCount: number,
	metadata?: Record<string, unknown>,
): Promise<void> {
	try {
		const price = calculateQueuePrice(messageCount);
		await db.insert(tables.queueUsageLog).values({
			...rowIdentity(),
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

/**
 * What a new row says about its request. With request logs off that is the
 * full hour; the default id would be made of the exact time.
 */
function rowIdentity(
	anonymous = requestLogMode() !== "full",
): { id: string; createdAt: Date; updatedAt: Date } | undefined {
	if (!anonymous) {
		return undefined;
	}
	const hour = fullHour(Date.now());
	return { id: randomUUID(), createdAt: hour, updatedAt: hour };
}

export const queueRoutes = new Hono();

// Send a single message to a queue
queueRoutes.post("/send", async (c) => {
	try {
		const req: SendMessageRequest = await c.req.json();

		const visibleAt = req.delaySeconds
			? new Date(Date.now() + req.delaySeconds * 1000)
			: new Date();

		const [message] = await db
			.insert(tables.queueMessage)
			.values({
				...rowIdentity(),
				queueId: req.queueId,
				sourceProjectId: req.sourceProjectId,
				sourceDeploymentId: req.sourceDeploymentId,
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
queueRoutes.post("/batch-send", async (c) => {
	try {
		const req: BatchSendRequest = await c.req.json();

		const messagesToInsert = req.messages.map((msg) => ({
			...rowIdentity(),
			queueId: req.queueId,
			sourceProjectId: req.sourceProjectId,
			sourceDeploymentId: req.sourceDeploymentId,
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
queueRoutes.post("/receive", async (c) => {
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
			with: { sourceProject: { columns: { requestLogs: true } } },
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
					...rowIdentity(
						message.sourceProjectId !== null &&
							message.sourceProject?.requestLogs !== RequestLogs.FULL,
					),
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
queueRoutes.post("/ack", async (c) => {
	try {
		const req: AckMessageRequest & { durationMs?: number } = await c.req.json();

		// Update delivery record
		const [delivery] = await db
			.update(tables.queueMessageDelivery)
			.set({
				success: true,
				durationMs: req.durationMs,
			})
			.where(
				and(
					eq(tables.queueMessageDelivery.id, req.deliveryId),
					eq(tables.queueMessageDelivery.messageId, req.messageId),
				),
			)
			.returning({ attempt: tables.queueMessageDelivery.attempt });

		if (!delivery) {
			return c.json({ success: true });
		}

		// Mark message as acknowledged
		await recordQueueOutcome(
			req.messageId,
			"success",
			{
				status: MessageStatus.ACKNOWLEDGED,
				acknowledgedAt: new Date(),
			},
			delivery.attempt,
		);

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
queueRoutes.post("/retry", async (c) => {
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
		const [delivery] = await db
			.update(tables.queueMessageDelivery)
			.set({
				success: false,
				errorMessage: req.error,
				durationMs: req.durationMs,
			})
			.where(
				and(
					eq(tables.queueMessageDelivery.id, req.deliveryId),
					eq(tables.queueMessageDelivery.messageId, req.messageId),
				),
			)
			.returning({ attempt: tables.queueMessageDelivery.attempt });

		if (!delivery) {
			return c.json({ success: true });
		}

		const maxAttempts = message.queue?.maxAttempts || 3;

		if (message.attempt >= maxAttempts) {
			// Move to dead letter
			await recordQueueOutcome(
				req.messageId,
				"failure",
				{
					status: MessageStatus.DEAD_LETTER,
					lastError: req.error,
					deadLetteredAt: new Date(),
				},
				delivery.attempt,
			);
		} else {
			// Put back in queue with backoff delay
			const backoffMs = Math.min(1000 * Math.pow(2, message.attempt), 300000);
			await recordQueueOutcome(
				req.messageId,
				"failure",
				{
					status: MessageStatus.PENDING,
					lastError: req.error,
					visibleAt: new Date(Date.now() + backoffMs),
				},
				delivery.attempt,
			);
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
