/**
 * Queue handler builder with typed payloads and validation.
 */

import { z } from "zod";

import type {
	QueueConfig,
	QueueDefinition,
	QueueHandlerFn,
	QueueContext,
	StateFactory,
} from "./types.js";
import type {
	QueueMessageEvent,
	ExecutionContext,
	MessageHandler,
} from "@meetploy/types";

/**
 * Build a message handler from registered queue handlers.
 */
export function buildMessageHandler<TEnv, TState>(
	queues: Map<string, QueueDefinition>,
	stateFactory: StateFactory<TEnv, TState> | null,
): MessageHandler<TEnv> {
	return async (
		event: QueueMessageEvent,
		env: TEnv,
		ctx: ExecutionContext,
	): Promise<void> => {
		const registration = queues.get(event.queueName);

		if (!registration) {
			// eslint-disable-next-line no-console
			console.warn(`No handler registered for queue: ${event.queueName}`);
			return;
		}

		const { config, handler } = registration;

		// Validate payload
		const parseResult = config.payload.safeParse(event.payload);
		if (!parseResult.success) {
			// eslint-disable-next-line no-console
			console.error(
				`Invalid queue payload for ${event.queueName}:`,
				z.treeifyError(parseResult.error),
			);
			throw new Error(
				`Queue payload validation failed: ${parseResult.error.message}`,
			);
		}

		// Build state
		const state = stateFactory
			? await stateFactory({
					env,
					request: new Request("http://queue.internal"),
				})
			: ({} as TState);

		// Track control flow
		let acknowledged = false;
		let shouldRetry = false;
		let _retryDelayMs: number | undefined;
		let deadLetterReason: string | undefined;

		const queueCtx: QueueContext<TEnv, TState, unknown> = {
			message: {
				id: event.id,
				queueName: event.queueName,
				payload: parseResult.data,
				attempt: event.attempt,
				timestamp: event.timestamp,
			},
			env,
			state,
			ctx,
			ack: () => {
				acknowledged = true;
			},
			retry: (delayMs) => {
				shouldRetry = true;
				_retryDelayMs = delayMs;
			},
			deadLetter: (reason) => {
				deadLetterReason = reason;
				acknowledged = true;
			},
		};

		try {
			await handler(queueCtx);
		} catch (error) {
			// If not explicitly acknowledged, propagate error for retry
			if (!acknowledged) {
				throw error;
			}
		}

		// Handle dead-letter
		if (deadLetterReason !== undefined) {
			// eslint-disable-next-line no-console
			console.error(`Dead-lettering message ${event.id}: ${deadLetterReason}`);
			// In a real implementation, this would send to a DLQ
			return;
		}

		// Handle retry request
		if (shouldRetry) {
			const maxRetries = config.maxRetries ?? 3;
			if (event.attempt < maxRetries) {
				// Throw to trigger retry
				throw new Error(
					`Retry requested (attempt ${event.attempt}/${maxRetries})`,
				);
			} else {
				// eslint-disable-next-line no-console
				console.error(
					`Max retries (${maxRetries}) exceeded for message ${event.id}`,
				);
			}
		}
	};
}

/**
 * Helper type for queue handler registration.
 */
export interface RegisterQueueHandler<
	TEnv,
	TState,
	TPayload extends z.ZodType,
> {
	config: QueueConfig<TPayload>;
	handler: QueueHandlerFn<TEnv, TState, z.infer<TPayload>>;
}
