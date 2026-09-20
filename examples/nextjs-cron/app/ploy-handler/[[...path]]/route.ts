/**
 * Ploy development handler route.
 * Re-exports handlers from @meetploy/nextjs so `ploy dev` can deliver cron
 * triggers to the worker entry's scheduled handler.
 */
export { GET, POST } from "@meetploy/nextjs/handler";
