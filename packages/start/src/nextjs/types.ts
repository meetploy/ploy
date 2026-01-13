/**
 * Types for Ploy Next.js context integration.
 */

import type { D1Database } from "@meetploy/types";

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
 * Default environment with common Ploy bindings.
 * Users can extend this via module augmentation.
 *
 * @example
 * ```typescript
 * // env.d.ts
 * declare module "@meetploy/start/nextjs" {
 *   interface PloyEnv {
 *     DB: D1Database;
 *   }
 * }
 * ```
 */
export interface PloyEnv {
	[key: string]: D1Database | unknown;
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
	};
	/**
	 * API URL for local development.
	 * @default "http://localhost:4002"
	 */
	apiUrl?: string;
}
