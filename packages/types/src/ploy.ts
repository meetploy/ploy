/**
 * Ploy Types
 * Core types for defining Ploy handlers and exports.
 */

import type { AuthHooks } from "./auth.js";
import type { EmailHandler } from "./email.js";
import type { QueueMessageEvent, QueueMessageResult } from "./queue.js";
import type { ScheduledHandler } from "./scheduled.js";
import type { TimerEvent } from "./timer.js";
import type { WorkflowHandlerConfig } from "./workflow.js";

/**
 * The fetch handler function signature.
 */
export type FetchHandler<TEnv = unknown> = (
	request: Request,
	env: TEnv,
	ctx: ExecutionContext,
) => Response | Promise<Response>;

/**
 * The message handler function signature for queue consumers. Returning
 * normally acknowledges the message and throwing retries it with the queue's
 * backoff. Return a QueueMessageResult to retry after a chosen delay or to
 * dead-letter the message right away.
 */
export type MessageHandler<TEnv = unknown> = (
	event: QueueMessageEvent,
	env: TEnv,
	ctx: ExecutionContext,
	// Handlers that return nothing are typed `void`, so it stays in the union.
	// eslint-disable-next-line @typescript-eslint/no-invalid-void-type
) => void | QueueMessageResult | Promise<void | QueueMessageResult>;

/**
 * The timer handler function signature for durable timers.
 */
export type TimerHandler<TEnv = unknown> = (
	event: TimerEvent,
	env: TEnv,
	ctx: ExecutionContext,
) => void | Promise<void>;

/**
 * Execution context provided to handlers.
 */
export interface ExecutionContext {
	/**
	 * Extend the lifetime of the request handler.
	 * @param promise - A promise to wait for before the handler completes.
	 */
	waitUntil: (promise: Promise<unknown>) => void;

	/**
	 * Abort the request handler.
	 * @param reason - Optional reason for the abort.
	 */
	passThroughOnException: () => void;
}

/**
 * A map of workflow names to their handler configurations.
 * Each workflow must be defined as a `{ handler, onError? }` object.
 */

export type WorkflowHandlers<TEnv = unknown> = Record<
	string,
	WorkflowHandlerConfig<TEnv, any, any>
>;

/**
 * The main Ploy handler interface.
 * Use this type with `satisfies` to type-check your worker exports.
 *
 * @example
 * ```typescript
 * export default {
 *   fetch(request, env) {
 *     return new Response("Hello!");
 *   },
 * } satisfies Ploy;
 * ```
 */
export interface PloyHandler<TEnv = unknown> {
	/**
	 * Handle incoming HTTP requests.
	 * @param request - The incoming request.
	 * @param env - Environment bindings.
	 * @param ctx - Execution context.
	 * @returns A Response or a Promise resolving to a Response.
	 */
	fetch?: FetchHandler<TEnv>;

	/**
	 * Handle incoming queue messages.
	 * @param event - The queue message event.
	 * @param env - Environment bindings.
	 * @param ctx - Execution context.
	 */
	message?: MessageHandler<TEnv>;

	/**
	 * Handle durable timer events.
	 * @param event - The timer event.
	 * @param env - Environment bindings.
	 * @param ctx - Execution context.
	 */
	timer?: TimerHandler<TEnv>;

	/**
	 * Workflow handlers defined by this worker.
	 * Keys are workflow names, values are workflow handler functions.
	 */
	workflows?: WorkflowHandlers<TEnv>;

	/**
	 * Handle scheduled cron triggers.
	 * @param event - The scheduled event containing the cron pattern and timestamp.
	 * @param env - Environment bindings.
	 * @param ctx - Execution context.
	 */
	scheduled?: ScheduledHandler<TEnv>;

	/**
	 * Handle email received at the addresses in `email.receive` or the
	 * project's `email.inbox` address.
	 * @param message - The received email.
	 * @param env - Environment bindings.
	 * @param ctx - Execution context.
	 */
	email?: EmailHandler<TEnv>;

	/**
	 * Ploy Auth lifecycle hooks. Called while Auth hooks are turned on in the
	 * project's auth settings, and always during `ploy dev`.
	 */
	auth?: AuthHooks<TEnv>;
}

/**
 * Backward-compatible alias for PloyHandler.
 * @deprecated Use PloyHandler instead.
 */
export type Ploy<TEnv = unknown> = PloyHandler<TEnv>;
