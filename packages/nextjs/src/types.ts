/**
 * Types for Ploy Next.js context integration.
 */

import type {
	DBDatabase as DBDatabaseType,
	DBPreparedStatement as DBPreparedStatementType,
	DBResult as DBResultType,
	DBResultMeta as DBResultMetaType,
	QueueBinding as QueueBindingType,
	QueueSendOptions as QueueSendOptionsType,
	QueueSendResult as QueueSendResultType,
	QueueBatchMessage as QueueBatchMessageType,
	QueueSendBatchResult as QueueSendBatchResultType,
	WorkflowBinding as WorkflowBindingType,
	WorkflowExecution as WorkflowExecutionType,
	WorkflowTriggerResult as WorkflowTriggerResultType,
} from "@meetploy/types";

// Re-export DB types for convenience
export type DBDatabase = DBDatabaseType;
export type DBPreparedStatement = DBPreparedStatementType;
export type DBResult<T = unknown> = DBResultType<T>;
export type DBResultMeta = DBResultMetaType;

// Re-export Queue types for convenience
export type QueueBinding = QueueBindingType;
export type QueueSendOptions = QueueSendOptionsType;
export type QueueSendResult = QueueSendResultType;
export type QueueBatchMessage = QueueBatchMessageType;
export type QueueSendBatchResult = QueueSendBatchResultType;

// Re-export Workflow types for convenience
export type WorkflowBinding = WorkflowBindingType;
export type WorkflowExecution = WorkflowExecutionType;
export type WorkflowTriggerResult = WorkflowTriggerResultType;

/**
 * Cloudflare request properties (cf object).
 * Simplified type for common properties.
 */
export interface CfProperties {
	colo?: string;
	country?: string;
	city?: string;
	continent?: string;
	latitude?: string;
	longitude?: string;
	postalCode?: string;
	region?: string;
	regionCode?: string;
	timezone?: string;
}

/**
 * Execution context for waitUntil operations.
 */
export interface PloyExecutionContext {
	waitUntil: (promise: Promise<unknown>) => void;
	passThroughOnException: () => void;
}

/**
 * Ploy context available in Next.js Server Components and API routes.
 */
export interface PloyContext<TEnv = PloyEnv> {
	/** Environment bindings (DB, queues, etc.) */
	env: TEnv;
	/** Cloudflare request properties (cf object) */
	cf?: CfProperties;
	/** Execution context for waitUntil */
	ctx?: PloyExecutionContext;
}

/**
 * Environment bindings for Ploy applications.
 *
 * Extend this interface via module augmentation to get type-safe bindings:
 *
 * @example
 * ```typescript
 * // env.d.ts in your project root
 * import type { DBDatabase } from "@meetploy/types";
 *
 * declare module "@meetploy/nextjs" {
 *   interface PloyEnv {
 *     DB: DBDatabase;
 *     // Add other bindings as needed
 *   }
 * }
 * ```
 *
 * Then use without generic parameter:
 * ```typescript
 * const { env } = getPloyContext();
 * const result = await env.DB.prepare("SELECT * FROM users").all();
 * ```
 */
export interface PloyEnv {
	// Index signature allows dynamic access while supporting module augmentation
	[key: string]: unknown;
}

/**
 * Options for getPloyContext.
 */
export interface GetPloyContextOptions {
	/**
	 * Enable async mode for SSG routes.
	 * Use this when calling from static generation context.
	 */
	async?: boolean;
}

/**
 * Configuration for initPloyForDev.
 */
export interface PloyDevConfig {
	/**
	 * Path to ploy.yaml or binding configuration.
	 * @default "./ploy.yaml"
	 */
	configPath?: string;
	/**
	 * Manual binding configuration.
	 * If provided, takes precedence over ploy.yaml.
	 */
	bindings?: {
		/** Map of binding name to database ID */
		db?: Record<string, string>;
		/** Map of binding name to queue name */
		queue?: Record<string, string>;
		/** Map of binding name to workflow name */
		workflow?: Record<string, string>;
	};
	/**
	 * API URL for local development.
	 * @default "http://localhost:4003"
	 */
	apiUrl?: string;
	/**
	 * Override the handler URL for queue and workflow processing.
	 * By default, uses http://localhost:PORT/_ploy/handler.
	 * Only needed if you have a custom route setup.
	 * @internal
	 */
	queueHandlerUrl?: string;
}
