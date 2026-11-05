import type { ExecutionContext } from "./ploy.js";
/** Public binding identity metadata on private platform cron deliveries, not authorization. */
export interface ScheduledPlatformContext {
	organizationId: string;
	projectId: string;
	deploymentId: string;
	cronBindingId: string;
	cronBindingName: string;
	cronExecutionId: string;
	databaseBindings: { bindingName: string; databaseId: string }[];
	cacheBindings: { bindingName: string; cacheId: string; cacheName: string }[];
}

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
	/** Present only for complete private platform cron deliveries. Metadata is not authority. */
	platformContext?: ScheduledPlatformContext;
}

/**
 * The scheduled handler function signature for cron triggers.
 */
export type ScheduledHandler<TEnv = unknown> = (
	event: ScheduledEvent,
	env: TEnv,
	ctx: ExecutionContext,
) => void | Promise<void>;
