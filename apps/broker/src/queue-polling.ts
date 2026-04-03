import { eq, inArray, sql } from "drizzle-orm";

import { db, MessageStatus, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { buildQueueDeliveryPlan } from "./queue-batching.js";

const HANDLER_URL = process.env.HANDLER_URL || "http://localhost:8080";
const QUEUE_POLL_INTERVAL = Number(process.env.QUEUE_POLL_INTERVAL) || 1000;
const QUEUE_POLL_BATCH_SIZE = Math.max(
	1,
	Number(process.env.QUEUE_POLL_BATCH_SIZE) || 100,
);

let isShuttingDown = false;

interface ClaimedQueueMessage {
	id: string;
	createdAt: Date | string;
	availableAt: Date | string;
	attempt: number;
	payload: unknown;
	deploymentHost: string | null;
	queueId: string;
	queueName: string;
	sourceProjectId: string | null;
	maxAttempts: number;
	visibilityTimeoutSeconds: number;
	batchMaxItems?: number;
	batchMaxWaitMs?: number;
}

async function claimPendingQueueMessages(): Promise<ClaimedQueueMessage[]> {
	return await db.transaction(async (tx) => {
		const result = await tx.execute(sql`
			WITH claimed AS (
				SELECT
					${tables.queueMessage.id} AS id,
					${tables.queueMessage.visibleAt} AS "availableAt"
				FROM ${tables.queueMessage}
				WHERE ${tables.queueMessage.status} = ${MessageStatus.PENDING}
					AND ${tables.queueMessage.visibleAt} <= NOW()
				ORDER BY ${tables.queueMessage.visibleAt}
				FOR UPDATE SKIP LOCKED
				LIMIT ${QUEUE_POLL_BATCH_SIZE}
			)
			UPDATE ${tables.queueMessage}
			SET
				status = ${MessageStatus.PROCESSING},
				attempt = ${tables.queueMessage.attempt} + 1,
				visible_at = NOW() + MAKE_INTERVAL(
					secs => COALESCE(${tables.queue.visibilityTimeoutSeconds}, 30)
				),
				updated_at = NOW()
			FROM claimed, ${tables.queue}
			WHERE ${tables.queueMessage.id} = claimed.id
				AND ${tables.queue.id} = ${tables.queueMessage.queueId}
			RETURNING
				${tables.queueMessage.id} AS "id",
				${tables.queueMessage.createdAt} AS "createdAt",
				claimed."availableAt" AS "availableAt",
				${tables.queueMessage.attempt} AS "attempt",
				${tables.queueMessage.payload} AS "payload",
				${tables.queueMessage.deploymentHost} AS "deploymentHost",
				${tables.queueMessage.queueId} AS "queueId",
				${tables.queueMessage.sourceProjectId} AS "sourceProjectId",
				${tables.queue.name} AS "queueName",
				${tables.queue.maxAttempts} AS "maxAttempts",
				${tables.queue.visibilityTimeoutSeconds} AS "visibilityTimeoutSeconds"
		`);

		return result.rows as unknown as ClaimedQueueMessage[];
	});
}

async function applyQueueBindingBatchConfig(
	messages: ClaimedQueueMessage[],
): Promise<ClaimedQueueMessage[]> {
	const queueIds = [...new Set(messages.map((message) => message.queueId))];
	const projectIds = [
		...new Set(
			messages
				.map((message) => message.sourceProjectId)
				.filter((projectId): projectId is string => projectId !== null),
		),
	];

	if (queueIds.length === 0 || projectIds.length === 0) {
		return messages;
	}

	const bindings = await db.query.projectQueueBinding.findMany({
		where: {
			queueId: { in: queueIds },
			projectId: { in: projectIds },
		},
	});

	const bindingConfigByKey = new Map(
		bindings.map((binding) => [
			`${binding.projectId}:${binding.queueId}`,
			{
				batchMaxItems: binding.batchMaxItems ?? undefined,
				batchMaxWaitMs: binding.batchMaxWaitMs ?? undefined,
			},
		]),
	);

	return messages.map((message) => {
		if (!message.sourceProjectId) {
			return message;
		}

		const config = bindingConfigByKey.get(
			`${message.sourceProjectId}:${message.queueId}`,
		);
		if (!config) {
			return message;
		}

		return {
			...message,
			batchMaxItems: config.batchMaxItems,
			batchMaxWaitMs: config.batchMaxWaitMs,
		};
	});
}

async function releaseClaimedQueueMessages(
	messages: ClaimedQueueMessage[],
): Promise<void> {
	await Promise.all(
		messages.map((message) =>
			db
				.update(tables.queueMessage)
				.set({
					status: MessageStatus.PENDING,
					visibleAt:
						message.availableAt instanceof Date
							? message.availableAt
							: new Date(message.availableAt),
					attempt: Math.max(0, message.attempt - 1),
				})
				.where(eq(tables.queueMessage.id, message.id)),
		),
	);
}

async function processQueueBatch(messages: ClaimedQueueMessage[]): Promise<void> {
	const [firstMessage] = messages;
	const createdMessages = messages.map((message) => ({
		id: message.id,
		payload: message.payload,
		attempt: message.attempt,
		timestamp:
			message.createdAt instanceof Date
				? message.createdAt.toISOString()
				: new Date(message.createdAt).toISOString(),
	}));

	if (!firstMessage.deploymentHost) {
		logger.warn("Queue message missing deploymentHost, skipping", {
			messageIds: messages.map((message) => message.id),
		});
		await db
			.update(tables.queueMessage)
			.set({
				status: MessageStatus.DEAD_LETTER,
				deadLetteredAt: new Date(),
				lastError: "Missing deployment host",
			})
			.where(
				inArray(
					tables.queueMessage.id,
					messages.map((message) => message.id),
				),
			);
		return;
	}

	try {
		const response = await fetch(`${HANDLER_URL}/_ploy/queue/message`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Ploy-Queue-Name": firstMessage.queueName,
				"X-Ploy-Host": firstMessage.deploymentHost,
			},
			body: JSON.stringify(
				messages.length === 1
					? {
							payload: firstMessage.payload,
							attempt: firstMessage.attempt,
							timestamp: createdMessages[0]?.timestamp,
					  }
					: {
							queueName: firstMessage.queueName,
							messages: createdMessages,
					  },
			),
		});

		if (!response.ok) {
			const errorText = await response.text();
			throw new Error(`Handler returned ${response.status}: ${errorText}`);
		}

		const result = await response.json();
		if (!result.success) {
			throw new Error(result.error || "Message processing failed");
		}

		await db
			.update(tables.queueMessage)
			.set({
				status: MessageStatus.ACKNOWLEDGED,
				acknowledgedAt: new Date(),
			})
			.where(
				inArray(
					tables.queueMessage.id,
					messages.map((message) => message.id),
				),
			);

		logger.info("Queue message batch processed", {
			messageIds: messages.map((message) => message.id),
			queueName: firstMessage.queueName,
			batchSize: messages.length,
		});
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		logger.error("Queue message batch processing error", {
			messageIds: messages.map((message) => message.id),
			error: errorMessage,
		});

		for (const message of messages) {
			if (message.attempt >= message.maxAttempts) {
				await db
					.update(tables.queueMessage)
					.set({
						status: MessageStatus.DEAD_LETTER,
						deadLetteredAt: new Date(),
						lastError: errorMessage,
					})
					.where(eq(tables.queueMessage.id, message.id));
				continue;
			}

			const backoffMs = Math.min(1000 * Math.pow(2, message.attempt - 1), 60000);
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
		const pendingMessages = await applyQueueBindingBatchConfig(
			await claimPendingQueueMessages(),
		);
		const deliveryPlan = buildQueueDeliveryPlan(pendingMessages);

		if (deliveryPlan.release.length > 0) {
			await releaseClaimedQueueMessages(deliveryPlan.release);
		}

		for (const batch of deliveryPlan.deliveries) {
			// Don't start new messages during shutdown
			if (isShuttingDown) {
				break;
			}

			processQueueBatch(batch).catch((error) => {
				logger.error("Unexpected error processing queue message batch", {
					messageIds: batch.map((message) => message.id),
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
		batchSize: QUEUE_POLL_BATCH_SIZE,
	});

	// Return cleanup function for graceful shutdown
	return async () => {
		isShuttingDown = true;
		clearInterval(intervalId);
		logger.info("Queue polling stopped");
	};
}
