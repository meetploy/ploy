/**
 * AsyncLocalStorage-based context for Ploy Next.js integration.
 *
 * This provides request-scoped access to Ploy bindings (DB, etc.) from
 * anywhere in your Next.js application, similar to Cloudflare's
 * getCloudflareContext().
 */

import type { PloyContext, GetPloyContextOptions } from "./types.js";

/**
 * Symbol for global context storage.
 * This allows cross-module access to the context without direct imports.
 */
const PLOY_CONTEXT_SYMBOL = Symbol.for("__ploy-context__");

/**
 * Get the current Ploy context.
 *
 * Works in both production (workerd) and development (next dev).
 * In production, the context is set by the Ploy handler wrapper.
 * In development, call initPloyForDev() in your next.config to set up context.
 *
 * For type-safe bindings, extend the PloyEnv interface via module augmentation:
 *
 * @example
 * ```typescript
 * // env.d.ts
 * import type { D1Database } from "@meetploy/types";
 *
 * declare module "@meetploy/start/nextjs" {
 *   interface PloyEnv {
 *     DB: D1Database;
 *   }
 * }
 * ```
 *
 * @example
 * ```typescript
 * // In a Server Component or API route - no generic needed!
 * import { getPloyContext } from "@meetploy/start/nextjs";
 *
 * export default async function Page() {
 *   const { env } = getPloyContext();
 *   const users = await env.DB.prepare("SELECT * FROM users").all();
 *   return <ul>{users.results.map(u => <li key={u.id}>{u.name}</li>)}</ul>;
 * }
 * ```
 *
 * @example
 * ```typescript
 * // For SSG routes, use async mode
 * const { env } = await getPloyContext({ async: true });
 * ```
 */
export function getPloyContext(options: { async: true }): Promise<PloyContext>;
export function getPloyContext(options?: GetPloyContextOptions): PloyContext;
export function getPloyContext(
	options?: GetPloyContextOptions,
): PloyContext | Promise<PloyContext> {
	// Try AsyncLocalStorage first (production runtime)
	const alsContext = (globalThis as unknown as Record<symbol, PloyContext>)[
		PLOY_CONTEXT_SYMBOL
	];
	if (alsContext) {
		return options?.async ? Promise.resolve(alsContext) : alsContext;
	}

	// Fallback to dev context (set by initPloyForDev)
	const devContext = (
		globalThis as unknown as Record<string, PloyContext | undefined>
	).__PLOY_DEV_CONTEXT__;
	if (devContext) {
		return options?.async ? Promise.resolve(devContext) : devContext;
	}

	// If async mode, return empty context (for SSG where bindings aren't available)
	if (options?.async) {
		return Promise.resolve({
			env: {},
			cf: undefined,
			ctx: undefined,
		});
	}

	throw new Error(
		`getPloyContext() called outside of request context.\n\n` +
			`In production, this is automatically set up by the Ploy handler.\n` +
			`In development, add this to your next.config.ts:\n\n` +
			`  import { initPloyForDev } from "@meetploy/start/nextjs";\n\n` +
			`  if (process.env.NODE_ENV === "development") {\n` +
			`    await initPloyForDev();\n` +
			`  }\n\n` +
			`For SSG routes, use { async: true }:\n` +
			`  const { env } = await getPloyContext({ async: true });`,
	);
}
