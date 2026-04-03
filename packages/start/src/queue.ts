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
	QueueMessageBatch,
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
		event: QueueMessageEvent | QueueMessageBatch,
		env: TEnv,
		ctx: ExecutionContext,
	): Promise<void> => {
		if ("messages" in event) {
			for (const message of event.messages) {
				await processQueueMessage(message, env, ctx);
			}
			return;
		}

		await processQueueMessage(event, env, ctx);
	};

	async function processQueueMessage(
		event: QueueMessageEvent,
		env: TEnv,
		ctx: ExecutionContext,
	): Promise<void> {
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

		// Track control flow (using object to allow closure mutation tracking)
		const flow = {
			acknowledged: false,
			shouldRetry: false,
			retryDelayMs: undefined as number | undefined,
			deadLetterReason: undefined as string | undefined,
		};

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
				flow.acknowledged = true;
			},
			retry: (delayMs) => {
				flow.shouldRetry = true;
				flow.retryDelayMs = delayMs;
			},
			deadLetter: (reason) => {
				flow.deadLetterReason = reason;
				flow.acknowledged = true;
			},
		};

		try {
			await handler(queueCtx);
		} catch (error) {
			// If not explicitly acknowledged, propagate error for retry
			if (!flow.acknowledged) {
				throw error;
			}
		}

		// Handle dead-letter
		if (flow.deadLetterReason !== undefined) {
			// eslint-disable-next-line no-console
			console.error(
				`Dead-lettering message ${event.id}: ${flow.deadLetterReason}`,
			);
			// In a real implementation, this would send to a DLQ
			return;
		}

		// Handle retry request
		if (flow.shouldRetry) {
			const maxRetries = config.maxRetries ?? 3;
			if (event.attempt < maxRetries) {
				// Throw to trigger retry
				throw new Error(
					`Retry requested (attempt ${String(event.attempt)}/${String(maxRetries)})`,
				);
			} else {
				// eslint-disable-next-line no-console
				console.error(
					`Max retries (${String(maxRetries)}) exceeded for message ${event.id}`,
				);
			}
		}
	}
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
