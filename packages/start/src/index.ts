// Release 2025-01
/**
 * @meetploy/start - Ploy backend framework
 *
 * A type-safe, Elysia-style framework for building Cloudflare Workers
 * with automatic type inference, Zod validation, and OpenAPI generation.
 *
 * @example
 * ```typescript
 * import { ploy, withDrizzle, cors, z } from "@meetploy/start";
 * import * as schema from "./schema.js";
 *
 * interface Env {
 *   DB: Database;
 *   TASKS: QueueBinding;
 * }
 *
 * const app = ploy<Env>()
 *   .state(withDrizzle("DB", schema))
 *   .use(cors({ origin: "*" }))
 *   .openapi({ path: "/docs", info: { title: "My API", version: "1.0.0" } })
 *   .get("/users", {
 *     query: z.object({ limit: z.coerce.number().default(10) }),
 *     response: z.object({ users: z.array(userSchema) }),
 *   }, async (ctx) => {
 *     const users = await ctx.state.db.select().from(schema.users).limit(ctx.query.limit);
 *     return { users };
 *   })
 *   .queue("tasks", {
 *     payload: z.object({ type: z.string(), data: z.unknown() }),
 *   }, async (ctx) => {
 *     console.log("Received:", ctx.message.payload);
 *     ctx.ack();
 *   });
 *
 * export default app.build();
 * ```
 */

// Core exports
export { PloyWorker, ploy } from "./ploy-worker.js";
export { Router } from "./router.js";

// Database exports
export {
	createDrizzle,
	withDrizzle,
	createRawDB,
	withRawDB,
} from "./db/index.js";
export type { DrizzleD1Database, RawDBHelpers } from "./db/index.js";

// Middleware exports
export { cors, logger, auth, rateLimit } from "./middleware.js";
export type {
	CorsOptions,
	LoggerOptions,
	RateLimitOptions,
} from "./middleware.js";

// OpenAPI exports
export { generateOpenAPIDocument, serveSwaggerUI } from "./openapi/index.js";
export type { OpenAPIDocument, PathOperation } from "./openapi/index.js";

// Type exports
export type {
	// Core types
	HTTPMethod,
	ExtractPathParams,
	RouteConfig,
	RouteDefinition,
	RouteHandlerFn,
	RouteContext,
	// State and middleware
	StateFactory,
	NextFunction,
	MiddlewareContext,
	Middleware,
	// Queue types
	QueueConfig,
	QueueDefinition,
	QueueHandlerFn,
	QueueContext,
	// Workflow types
	WorkflowConfig,
	WorkflowDefinition,
	WorkflowHandlerFn,
	EnhancedWorkflowContext,
	EnhancedWorkflowStep,
	DurationString,
	// OpenAPI config
	OpenAPIConfig,
	// Re-exports from @meetploy/types
	ExecutionContext,
	FetchHandler,
	MessageHandler,
	WorkflowHandlers,
	Ploy,
} from "./types.js";

// Sandbox exports
export { getSandbox } from "./sandbox.js";
export type {
	SandboxClient,
	SandboxSession,
	SandboxSessionOptions,
	SandboxNamespace,
	ExecResult,
	ExecOptions,
	FileEntry,
	GitCheckoutOptions,
} from "./sandbox.js";

// Re-export zod for convenience
export { z } from "zod";
