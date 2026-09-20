/**
 * Ploy development handler route, created by @meetploy/nextjs.
 *
 * Delivers queue messages, workflow steps, and cron triggers to the handlers
 * exported from your ploy.ts (or worker/index.ts) while running locally.
 */
export { GET, POST } from "@meetploy/nextjs/handler";
