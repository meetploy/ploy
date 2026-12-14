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
	QueueMessageResult,
} from "@meetploy/types";

/**
 * Fails the delivery with a result the platform reads from the thrown error:
 * a retry after a chosen delay, or an immediate dead-letter. A platform that
 * predates these results treats it as any thrown error and retries the message
 * with the queue's backoff, so the message is never lost.
 */
function queueResultError(result: QueueMessageResult): Error {
	const error = new Error(result.reason);
	Object.defineProperty(error, Symbol.for("ploy.queue.result"), {
		value: result,
	});
	return error;
}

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
		const { config, handler } = resolveQueueHandler(queues, event.queueName);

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
			deadLettered: false,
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
				flow.deadLettered = true;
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

		if (flow.deadLettered) {
			throw queueResultError({
				action: "deadLetter",
				reason: flow.deadLetterReason || "Dead-lettered by the queue handler",
			});
		}

		if (flow.shouldRetry) {
			const maxRetries = config.maxRetries ?? 3;
			if (event.attempt < maxRetries) {
				throw queueResultError({
					action: "retry",
					delayMs: flow.retryDelayMs,
					reason: `Retry requested (attempt ${String(event.attempt)}/${String(maxRetries)})`,
				});
			} else {
				// eslint-disable-next-line no-console
				console.error(
					`Max retries (${String(maxRetries)}) exceeded for message ${event.id}`,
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
/**
 * Find the handler registered for a delivered message. Messages carry the
 * queue name from ploy.yaml (`TASKS: tasks` delivers "tasks"), so handlers are
 * matched by queue name, falling back to a unique case-insensitive match so
 * `.queue("TASKS")` keeps working for `TASKS: tasks`.
 *
 * Throws when no handler matches, so the message is retried and dead-lettered
 * instead of being acknowledged without running any handler.
 */
export function resolveQueueHandler(
	queues: Map<string, QueueDefinition>,
	queueName: string,
): QueueDefinition {
	const exact = queues.get(queueName);
	if (exact) {
		return exact;
	}

	const lowerName = queueName.toLowerCase();
	const matches = [...queues.entries()].filter(
		([name]) => name.toLowerCase() === lowerName,
	);
	if (matches.length === 1) {
		return matches[0][1];
	}

	const registered = [...queues.keys()].map((name) => `"${name}"`).join(", ");
	throw new Error(
		matches.length > 1
			? `Queue "${queueName}" matches several handlers (${registered}); register it with .queue("${queueName}")`
			: `No handler registered for queue "${queueName}" (registered: ${registered || "none"}). Pass the queue name from ploy.yaml to .queue(), e.g. .queue("${queueName}")`,
	);
}
