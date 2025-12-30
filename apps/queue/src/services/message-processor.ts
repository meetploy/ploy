import { and, db, eq, QueueMessageStatus, tables } from "@ploy/db";
import { logger } from "@ploy/logger";

const POLL_INTERVAL_MS = 1000;
const VISIBILITY_TIMEOUT_SECONDS = 30;
const MAX_BATCH_SIZE = 10;
const HANDLER_URL = process.env.HANDLER_URL || "http://localhost:8787";

export class MessageProcessor {
	private isRunning = false;
	private shouldStop = false;
	private processingPromise: Promise<void> | null = null;

	public async start(): Promise<void> {
		if (this.isRunning) {
			logger.warn("Message processor already running");
			return;
		}

		this.isRunning = true;
		this.shouldStop = false;

		logger.info("Starting message processor", {
			pollInterval: POLL_INTERVAL_MS,
			visibilityTimeout: VISIBILITY_TIMEOUT_SECONDS,
			maxBatchSize: MAX_BATCH_SIZE,
		});

		this.processingPromise = this.processLoop();
	}

	public async stop(): Promise<void> {
		if (!this.isRunning) {
			return;
		}

		logger.info("Stopping message processor");
		this.shouldStop = true;

		// Wait for current processing to complete
		if (this.processingPromise) {
			const timeout = new Promise<void>((resolve) => {
				setTimeout(resolve, 15000);
			});
			await Promise.race([this.processingPromise, timeout]);
		}

		this.isRunning = false;
		logger.info("Message processor stopped");
	}

	private async processLoop(): Promise<void> {
		while (!this.shouldStop) {
			try {
				await this.processPendingMessages();
			} catch (error) {
				logger.error(
					"Error in message processor loop",
					error instanceof Error ? error : new Error(String(error)),
				);
				// Back off on error
				await this.sleep(5000);
			}

			await this.sleep(POLL_INTERVAL_MS);
		}
	}

	private async processPendingMessages(): Promise<void> {
		const now = new Date();

		// Find messages that are pending and visible
		const messages = await db.query.queueMessage.findMany({
			where: {
				status: { eq: QueueMessageStatus.PENDING },
				visibleAt: { lte: now },
			},
			limit: MAX_BATCH_SIZE,
			orderBy: (t, { asc }) => [asc(t.visibleAt)],
		});

		if (messages.length === 0) {
			return;
		}

		logger.debug("Processing messages", { count: messages.length });

		// Process each message
		for (const message of messages) {
			if (this.shouldStop) {
				break;
			}

			await this.processMessage(message);
		}
	}

	private async processMessage(
		message: typeof tables.queueMessage.$inferSelect,
	): Promise<void> {
		const startTime = Date.now();

		// Claim the message by setting it to processing and extending visibility
		const visibleAt = new Date(Date.now() + VISIBILITY_TIMEOUT_SECONDS * 1000);

		const [claimed] = await db
			.update(tables.queueMessage)
			.set({
				status: QueueMessageStatus.PROCESSING,
				visibleAt,
			})
			.where(
				and(
					eq(tables.queueMessage.id, message.id),
					eq(tables.queueMessage.status, QueueMessageStatus.PENDING),
				),
			)
			.returning();

		if (!claimed) {
			// Another processor claimed this message
			return;
		}

		logger.info("Processing message", {
			messageId: message.id,
			queueName: message.queueName,
			attempt: message.attempt + 1,
		});

		try {
			// Get the project's latest deployment
			const project = await db.query.project.findFirst({
				where: {
					id: { eq: message.projectId },
				},
			});

			if (!project || !project.latestDeploymentId) {
				throw new Error("Project or deployment not found");
			}

			// Call the handler's message endpoint
			const response = await fetch(`${HANDLER_URL}/internal/message`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Ploy-Project-Id": message.projectId,
					"X-Ploy-Deployment-Id": project.latestDeploymentId,
				},
				body: JSON.stringify({
					id: message.id,
					queue: message.queueName,
					payload: message.payload,
					attempt: message.attempt + 1,
					timestamp: message.createdAt.toISOString(),
				}),
			});

			const durationMs = Date.now() - startTime;

			if (response.ok) {
				// Message processed successfully
				await this.acknowledgeMessage(message.id, durationMs);
			} else {
				const errorText = await response.text();
				throw new Error(`Handler returned ${response.status}: ${errorText}`);
			}
		} catch (error) {
			const durationMs = Date.now() - startTime;
			const errorMessage =
				error instanceof Error ? error.message : String(error);

			await this.handleFailure(message, errorMessage, durationMs);
		}
	}

	private async acknowledgeMessage(
		messageId: string,
		durationMs: number,
	): Promise<void> {
		// Update message status
		await db
			.update(tables.queueMessage)
			.set({
				status: QueueMessageStatus.ACKNOWLEDGED,
				acknowledgedAt: new Date(),
			})
			.where(eq(tables.queueMessage.id, messageId));

		// Get the message to record delivery
		const message = await db.query.queueMessage.findFirst({
			where: { id: { eq: messageId } },
		});

		if (message) {
			// Record successful delivery
			await db.insert(tables.queueMessageDelivery).values({
				messageId,
				attempt: message.attempt + 1,
				success: true,
				durationMs,
			});
		}

		logger.info("Message acknowledged", { messageId, durationMs });
	}

	private async handleFailure(
		message: typeof tables.queueMessage.$inferSelect,
		errorMessage: string,
		durationMs: number,
	): Promise<void> {
		const newAttempt = message.attempt + 1;

		// Record failed delivery
		await db.insert(tables.queueMessageDelivery).values({
			messageId: message.id,
			attempt: newAttempt,
			success: false,
			durationMs,
			errorMessage,
		});

		if (newAttempt >= message.maxAttempts) {
			// Move to dead letter queue
			await db
				.update(tables.queueMessage)
				.set({
					status: QueueMessageStatus.DEAD_LETTER,
					attempt: newAttempt,
					lastError: errorMessage,
					deadLetteredAt: new Date(),
				})
				.where(eq(tables.queueMessage.id, message.id));

			logger.warn("Message moved to dead letter queue", {
				messageId: message.id,
				attempt: newAttempt,
				error: errorMessage,
			});
		} else {
			// Calculate exponential backoff
			const backoffSeconds = Math.min(60 * Math.pow(2, newAttempt), 3600);
			const visibleAt = new Date(Date.now() + backoffSeconds * 1000);

			await db
				.update(tables.queueMessage)
				.set({
					status: QueueMessageStatus.PENDING,
					attempt: newAttempt,
					lastError: errorMessage,
					visibleAt,
				})
				.where(eq(tables.queueMessage.id, message.id));

			logger.info("Message scheduled for retry", {
				messageId: message.id,
				attempt: newAttempt,
				nextAttemptAt: visibleAt.toISOString(),
				error: errorMessage,
			});
		}
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => {
			setTimeout(resolve, ms);
		});
	}
}
