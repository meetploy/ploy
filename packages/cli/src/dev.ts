/**
 * Re-export initPloyForDev from @meetploy/emulator for use in Next.js projects.
 *
 * @example
 * ```typescript
 * // next.config.ts
 * import { initPloyForDev } from "@meetploy/cli";
 *
 * if (process.env.NODE_ENV === "development") {
 *   await initPloyForDev();
 * }
 * ```
 */
export { initPloyForDev } from "@meetploy/emulator";
export type { PloyDevConfig } from "@meetploy/emulator";
