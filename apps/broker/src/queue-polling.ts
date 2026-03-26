import { eq } from "drizzle-orm";

import { db, MessageStatus, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

const HANDLER_URL = process.env.HANDLER_URL || "http://localhost:8080";
const QUEUE_POLL_INTERVAL = Number(process.env.QUEUE_POLL_INTERVAL) || 1000;

let isShuttingDown = false;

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
	// Stop polling during shutdown
	if (isShuttingDown) {
		return;
	}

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
			// Don't start new messages during shutdown
			if (isShuttingDown) {
				break;
			}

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

export function startQueuePolling(): () => Promise<void> {
	const intervalId = setInterval(pollQueueMessages, QUEUE_POLL_INTERVAL);
	logger.info("Queue message polling started", {
		intervalMs: QUEUE_POLL_INTERVAL,
	});

	// Return cleanup function for graceful shutdown
	return async () => {
		isShuttingDown = true;
		clearInterval(intervalId);
		logger.info("Queue polling stopped");
	};
}
