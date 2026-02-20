/**
 * Ploy Types
 * Core types for defining Ploy handlers and exports.
 */

import type { AlarmEvent } from "./alarm.js";
import type { QueueMessageEvent } from "./queue.js";
import type { ScheduledHandler } from "./scheduled.js";
import type { WorkflowHandler } from "./workflow.js";

/**
 * The fetch handler function signature.
 */
export type FetchHandler<TEnv = unknown> = (
	request: Request,
	env: TEnv,
	ctx: ExecutionContext,
) => Response | Promise<Response>;

/**
 * The message handler function signature for queue consumers.
 */
export type MessageHandler<TEnv = unknown> = (
	event: QueueMessageEvent,
	env: TEnv,
	ctx: ExecutionContext,
) => void | Promise<void>;

/**
 * The alarm handler function signature for durable alarms.
 */
export type AlarmHandler<TEnv = unknown> = (
	event: AlarmEvent,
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
 * A map of workflow names to their handler functions.
 */

export type WorkflowHandlers<TEnv = unknown> = Record<
	string,
	WorkflowHandler<TEnv, any, any>
>;

/**
 * The main Ploy export interface.
 * Use this type with `satisfies` to type-check your worker exports.
 *
 * @example
 * ```typescript
 * interface Env {
 *   DB: D1Database;
 *   TASKS: QueueBinding;
 * }
 *
 * export default {
 *   fetch(request, env) {
 *     return new Response("Hello!");
 *   },
 * } satisfies Ploy<Env>;
 * ```
 */
export interface Ploy<TEnv = unknown> {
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
	 * Handle durable alarm events.
	 * @param event - The alarm event.
	 * @param env - Environment bindings.
	 * @param ctx - Execution context.
	 */
	alarm?: AlarmHandler<TEnv>;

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
}
