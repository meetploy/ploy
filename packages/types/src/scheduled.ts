import type { ExecutionContext } from "./ploy.js";

/**
 * Event object passed to the scheduled handler.
 * Mirrors the Cloudflare Workers ScheduledEvent interface.
 */
export interface ScheduledEvent {
	/**
	 * The cron pattern that triggered this execution.
	 */
	cron: string;

	/**
	 * The time the scheduled event was triggered (milliseconds since epoch).
	 */
	scheduledTime: number;

	/**
	 * Signal that this invocation should not be retried.
	 */
	noRetry: () => void;
}

/**
 * The scheduled handler function signature for cron triggers.
 */
export type ScheduledHandler<TEnv = unknown> = (
	event: ScheduledEvent,
	env: TEnv,
	ctx: ExecutionContext,
) => void | Promise<void>;
