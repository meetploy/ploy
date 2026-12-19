// Release 2025-01
/**
 * Ploy Next.js Integration
 *
 * Provides request-scoped access to Ploy bindings (DB, etc.) from
 * anywhere in your Next.js application.
 *
 * @example
 * ```typescript
 * // In a Server Component or API route
 * import { getPloyContext } from "@meetploy/nextjs";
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
 * // In next.config.ts for development
 * import { initPloyForDev } from "@meetploy/nextjs";
 *
 * if (process.env.NODE_ENV === "development") {
 *   await initPloyForDev();
 * }
 *
 * export default nextConfig;
 * ```
 *
 * @packageDocumentation
 */

export { getPloyContext } from "./context.js";
export { initPloyForDev } from "./dev.js";
export { ployFetch } from "./config.js";
export { revalidatePath, revalidateTag } from "./revalidate.js";
export type { RevalidatePathType } from "./revalidate.js";
export type {
	PloyContext,
	PloyEnv,
	GetPloyContextOptions,
	PloyDevConfig,
	CfProperties,
	PloyExecutionContext,
	// DB types for convenience
	Database,
	DBPreparedStatement,
	DBResult,
	DBResultMeta,
} from "./types.js";
