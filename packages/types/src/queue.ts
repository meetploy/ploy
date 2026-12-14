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
export interface QueueMessageEvent {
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
	payload: unknown;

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
 * What a queue message handler may return instead of succeeding or throwing.
 *
 * - `{ action: "retry", delayMs?, reason? }` fails this delivery and
 *   redelivers the message after `delayMs` (at most 12 hours) instead of the
 *   queue's backoff. The message is still dead-lettered once it has used the
 *   queue's Max attempts.
 * - `{ action: "deadLetter", reason? }` moves the message to the dead-letter
 *   state right away, with `reason` as its last error.
 */
export type QueueMessageResult =
	| {
			action: "retry";
			/** Delay before the next attempt; the queue's backoff when omitted. */
			delayMs?: number;
			/** Recorded as the message's last error. */
			reason?: string;
	  }
	| {
			action: "deadLetter";
			/** Recorded as the message's last error. */
			reason?: string;
	  };
