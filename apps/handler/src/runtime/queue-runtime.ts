// Queue Runtime Module - Gets bundled with user workers
// This code runs inside the worker context and has access to fetch()

interface QueueMessage<T = unknown> {
	id: string;
	payload: T;
	attempt: number;
	deliveryId: string;
}

interface QueueSendResult {
	success: boolean;
	messageId?: string;
	error?: string;
}

interface QueueBatchSendResult {
	success: boolean;
	messageIds?: string[];
	error?: string;
}

interface QueueReceiveResult<T = unknown> {
	success: boolean;
	messages: QueueMessage<T>[];
	error?: string;
}

interface QueueAckResult {
	success: boolean;
	error?: string;
}

export interface Queue<T = unknown> {
	send: (
		payload: T,
		options?: { delaySeconds?: number },
	) => Promise<QueueSendResult>;
	sendBatch: (
		messages: Array<{ payload: T; delaySeconds?: number }>,
	) => Promise<QueueBatchSendResult>;
}

export interface MessageBatch<T = unknown> {
	messages: Array<{
		id: string;
		payload: T;
		attempt: number;
		ack: () => Promise<void>;
		retry: (options?: { error?: string }) => Promise<void>;
	}>;
	queue: string;
}

export function initializeQueue<T = unknown>(
	queueId: string,
	organizationId: string,
	sourceProjectId: string | undefined,
	serviceUrl: string,
): Queue<T> {
	return {
		async send(
			payload: T,
			options?: { delaySeconds?: number },
		): Promise<QueueSendResult> {
			const response = await fetch(`${serviceUrl}/queue/send`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					queueId,
					organizationId,
					sourceProjectId,
					payload,
					delaySeconds: options?.delaySeconds,
				}),
			});

			if (!response.ok) {
				const errorText = await response.text();
				return { success: false, error: `Queue send failed: ${errorText}` };
			}

			return (await response.json()) as QueueSendResult;
		},

		async sendBatch(
			messages: Array<{ payload: T; delaySeconds?: number }>,
		): Promise<QueueBatchSendResult> {
			const response = await fetch(`${serviceUrl}/queue/batch-send`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					queueId,
					organizationId,
					sourceProjectId,
					messages,
				}),
			});

			if (!response.ok) {
				const errorText = await response.text();
				return {
					success: false,
					error: `Queue batch send failed: ${errorText}`,
				};
			}

			return (await response.json()) as QueueBatchSendResult;
		},
	};
}

// Internal function to receive messages (used by handler for queue consumers)
export async function receiveMessages<T = unknown>(
	queueId: string,
	deploymentId: string,
	serviceUrl: string,
	options?: { maxMessages?: number; visibilityTimeoutSeconds?: number },
): Promise<QueueReceiveResult<T>> {
	const response = await fetch(`${serviceUrl}/queue/receive`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			queueId,
			deploymentId,
			maxMessages: options?.maxMessages ?? 10,
			visibilityTimeoutSeconds: options?.visibilityTimeoutSeconds ?? 30,
		}),
	});

	if (!response.ok) {
		const errorText = await response.text();
		return {
			success: false,
			messages: [],
			error: `Queue receive failed: ${errorText}`,
		};
	}

	return (await response.json()) as QueueReceiveResult<T>;
}

// Internal function to acknowledge a message
export async function ackMessage(
	messageId: string,
	deliveryId: string,
	serviceUrl: string,
	durationMs?: number,
): Promise<QueueAckResult> {
	const response = await fetch(`${serviceUrl}/queue/ack`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			messageId,
			deliveryId,
			durationMs,
		}),
	});

	if (!response.ok) {
		const errorText = await response.text();
		return { success: false, error: `Queue ack failed: ${errorText}` };
	}

	return (await response.json()) as QueueAckResult;
}

// Internal function to retry a message
export async function retryMessage(
	messageId: string,
	deliveryId: string,
	serviceUrl: string,
	options?: { error?: string; durationMs?: number },
): Promise<QueueAckResult> {
	const response = await fetch(`${serviceUrl}/queue/retry`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			messageId,
			deliveryId,
			error: options?.error,
			durationMs: options?.durationMs,
		}),
	});

	if (!response.ok) {
		const errorText = await response.text();
		return { success: false, error: `Queue retry failed: ${errorText}` };
	}

	return (await response.json()) as QueueAckResult;
}

// Create a message batch object for queue handlers
export function createMessageBatch<T = unknown>(
	queueName: string,
	rawMessages: QueueMessage<T>[],
	serviceUrl: string,
): MessageBatch<T> {
	return {
		queue: queueName,
		messages: rawMessages.map((msg) => ({
			id: msg.id,
			payload: msg.payload,
			attempt: msg.attempt,
			async ack(): Promise<void> {
				const startTime = Date.now();
				const result = await ackMessage(
					msg.id,
					msg.deliveryId,
					serviceUrl,
					Date.now() - startTime,
				);
				if (!result.success) {
					throw new Error(result.error ?? "Failed to acknowledge message");
				}
			},
			async retry(options?: { error?: string }): Promise<void> {
				const startTime = Date.now();
				const result = await retryMessage(msg.id, msg.deliveryId, serviceUrl, {
					error: options?.error,
					durationMs: Date.now() - startTime,
				});
				if (!result.success) {
					throw new Error(result.error ?? "Failed to retry message");
				}
			},
		})),
	};
}
