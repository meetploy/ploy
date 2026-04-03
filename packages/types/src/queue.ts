/**
 * Queue Types
 * These types provide a Ploy-compatible interface for queue operations.
 */

/**
 * Options for sending a message to a queue.
 */
export interface QueueSendOptions {
	/**
	 * Delay in seconds before the message becomes visible.
	 */
	delaySeconds?: number;
}

/**
 * A message to be sent in a batch operation.
 */
export interface QueueBatchMessage {
	/**
	 * The message payload.
	 */
	payload: unknown;

	/**
	 * Optional delay in seconds before the message becomes visible.
	 */
	delaySeconds?: number;
}

/**
 * Result of sending a single message to a queue.
 */
export interface QueueSendResult {
	/**
	 * The unique identifier of the sent message.
	 */
	messageId: string;
}

/**
 * Result of sending multiple messages to a queue.
 */
export interface QueueSendBatchResult {
	/**
	 * The unique identifiers of the sent messages.
	 */
	messageIds: string[];
}

/**
 * Queue binding interface for sending messages to a queue.
 */
export interface QueueBinding {
	/**
	 * Send a single message to the queue.
	 * @param payload - The message payload.
	 * @param opts - Optional send options.
	 * @returns A promise resolving to the send result with message ID.
	 */
	send: (payload: unknown, opts?: QueueSendOptions) => Promise<QueueSendResult>;

	/**
	 * Send multiple messages to the queue in a batch.
	 * @param messages - Array of messages to send.
	 * @returns A promise resolving to the batch send result with message IDs.
	 */
	sendBatch: (messages: QueueBatchMessage[]) => Promise<QueueSendBatchResult>;
}

/**
 * Event received when processing a queue message.
 */
export interface QueueMessageEvent<T = unknown> {
	/**
	 * The unique identifier of the message.
	 */
	id: string;

	/**
	 * The name of the queue this message was received from.
	 */
	queueName: string;

	/**
	 * The message payload.
	 */
	payload: T;

	/**
	 * The current delivery attempt number (1-based).
	 */
	attempt: number;

	/**
	 * The timestamp when the message was originally sent.
	 */
	timestamp: Date;
}

/**
 * Batch received when processing queued messages together.
 */
export interface QueueMessageBatch<T = unknown> {
	/**
	 * The queue name for this batch.
	 */
	queueName: string;

	/**
	 * Backward-compatible alias for queueName.
	 */
	queue: string;

	/**
	 * Messages included in the batch.
	 */
	messages: QueueMessageEvent<T>[];
}
