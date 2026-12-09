/**
 * Core types for @meetploy/start
 */

import type {
	ExecutionContext,
	FetchHandler,
	MessageHandler,
	WorkflowHandlers,
	Ploy,
} from "@meetploy/types";
import type { z } from "zod";

/**
 * HTTP methods supported by the router.
 */
export type HTTPMethod =
	| "GET"
	| "POST"
	| "PUT"
	| "PATCH"
	| "DELETE"
	| "OPTIONS"
	| "HEAD";

/**
 * Extract path parameters from a path pattern.
 * E.g., "/users/:id/posts/:postId" -> "id" | "postId"
 */
export type ExtractPathParams<T extends string> =
	T extends `${string}:${infer Param}/${infer Rest}`
		? Param | ExtractPathParams<`/${Rest}`>
		: T extends `${string}:${infer Param}`
			? Param
			: never;

/**
 * Route configuration with full schema definitions.
 */
export interface RouteConfig<
	TParams extends z.ZodType = z.ZodType,
	TQuery extends z.ZodType = z.ZodType,
	TBody extends z.ZodType = z.ZodType,
	TResponse extends z.ZodType = z.ZodType,
> {
	/** Path parameters schema */
	params?: TParams;
	/** Query string schema */
	query?: TQuery;
	/** Request body schema (POST/PUT/PATCH) */
	body?: TBody;
	/** Response schema for OpenAPI generation */
	response: TResponse;
	/** OpenAPI summary */
	summary?: string;
	/** OpenAPI description */
	description?: string;
	/** OpenAPI tags */
	tags?: string[];
}

/**
 * Internal route definition stored by the builder.
 */
export interface RouteDefinition {
	method: HTTPMethod;
	path: string;
	config: RouteConfig;
	handler: RouteHandlerFn<any, any, any, any, any>;
}

/**
 * Generic route handler function type.
 */
export type RouteHandlerFn<TEnv, TState, TParams, TQuery, TBody> = (
	ctx: RouteContext<TEnv, TState, TParams, TQuery, TBody>,
) => unknown;

/**
 * Route handler context with full type information.
 */
export interface RouteContext<TEnv, TState, TParams, TQuery, TBody> {
	/** Raw Cloudflare Request */
	request: Request;
	/** Raw Cloudflare env bindings - access any binding directly */
	env: TEnv;
	/** Cloudflare ExecutionContext */
	ctx: ExecutionContext;
	/** Derived state from .state() calls */
	state: TState;
	/** Validated and typed path parameters */
	params: TParams;
	/** Validated and typed query parameters */
	query: TQuery;
	/** Validated and typed request body */
	body: TBody;
	/** Return JSON response */
	json: (data: unknown, status?: number) => Response;
	/** Return text response */
	text: (data: string, status?: number) => Response;
	/** Return HTML response */
	html: (data: string, status?: number) => Response;
	/** Redirect to URL */
	redirect: (url: string, status?: 301 | 302 | 307 | 308) => Response;
}

/**
 * State factory function type.
 */
export type StateFactory<_TEnv, TState> = (ctx: {
	env: unknown;
	request: Request;
}) => TState | Promise<TState>;

/**
 * Middleware next function.
 */
export type NextFunction = () => Response | Promise<Response>;

/**
 * Middleware context.
 */
export interface MiddlewareContext<TEnv, TState> {
	request: Request;
	env: TEnv;
	state: TState;
	ctx: ExecutionContext;
	/** Set additional state for downstream handlers */
	set: (key: string, value: unknown) => void;
}

/**
 * Middleware function type.
 */
export type Middleware<
	TEnv = unknown,
	TState = unknown,
	_TNewState = object,
> = (
	ctx: MiddlewareContext<TEnv, TState>,
	next: NextFunction,
) => Response | Promise<Response>;

/**
 * Queue handler configuration.
 */
export interface QueueConfig<TPayload extends z.ZodType = z.ZodType> {
	/** Zod schema for payload validation */
	payload: TPayload;
	/**
	 * Attempt from which `ctx.retry()` stops failing the delivery: the message is
	 * acknowledged and an error logged (default: 3). Thrown errors are retried
	 * up to the queue's Max attempts instead.
	 */
	maxRetries?: number;
}

/**
 * Internal queue handler definition.
 */
export interface QueueDefinition<TPayload extends z.ZodType = z.ZodType> {
	config: QueueConfig<TPayload>;
	handler: QueueHandlerFn<any, any, z.infer<TPayload>>;
}

/**
 * Queue handler function type.
 */
export type QueueHandlerFn<TEnv, TState, TPayload> = (
	ctx: QueueContext<TEnv, TState, TPayload>,
) => void | Promise<void>;

/**
 * Queue handler context.
 */
export interface QueueContext<TEnv, TState, TPayload> {
	/** The queue message with typed payload */
	message: {
		id: string;
		queueName: string;
		payload: TPayload;
		attempt: number;
		timestamp: Date;
	};
	/** Raw Cloudflare env bindings */
	env: TEnv;
	/** Derived state */
	state: TState;
	/** Cloudflare ExecutionContext */
	ctx: ExecutionContext;
	/** Mark the message as processed, so an error thrown afterwards does not retry it */
	ack: () => void;
	/**
	 * Fail this delivery so the message is redelivered after `delayMs` (at most
	 * 12 hours), or with the queue's backoff when omitted, until `maxRetries` is
	 * reached. The message is still dead-lettered once it has used the queue's
	 * Max attempts.
	 */
	retry: (delayMs?: number) => void;
	/**
	 * Move the message to the dead-letter state right away, with `reason` as its
	 * last error, so it is not retried. An error thrown afterwards is ignored.
	 */
	deadLetter: (reason?: string) => void;
}

/**
 * Workflow handler configuration.
 */
export interface WorkflowConfig<
	TInput extends z.ZodType = z.ZodType,
	TOutput extends z.ZodType = z.ZodType,
> {
	/** Zod schema for workflow input validation */
	input: TInput;
	/** Zod schema for workflow output validation */
	output: TOutput;
	/** Default retry count for steps */
	defaultRetries?: number;
	/**
	 * Called when the workflow handler throws an unhandled error.
	 * Use this to notify, log, or clean up after a workflow failure.
	 * The error is re-thrown after this callback runs.
	 */
	onError?: (
		error: Error,
		ctx: EnhancedWorkflowContext<unknown, z.infer<TInput>>,
	) => Promise<void>;
}

/**
 * Internal workflow handler definition.
 */
export interface WorkflowDefinition<
	TInput extends z.ZodType = z.ZodType,
	TOutput extends z.ZodType = z.ZodType,
> {
	config: WorkflowConfig<TInput, TOutput>;
	handler: WorkflowHandlerFn<any, z.infer<TInput>, z.infer<TOutput>>;
}

/**
 * Workflow handler function type.
 */
export type WorkflowHandlerFn<TEnv, TInput, TOutput> = (
	ctx: EnhancedWorkflowContext<TEnv, TInput>,
) => Promise<TOutput>;

/**
 * Duration string format for workflow sleep.
 */
export type DurationString = `${number}s` | `${number}m` | `${number}h`;

/**
 * Enhanced workflow step interface.
 */
export interface EnhancedWorkflowStep {
	/**
	 * Run a named step in the workflow.
	 */
	run: <T>(
		name: string,
		fn: () => T | Promise<T>,
		opts?: {
			/** Callback retries only; false disables automatic callback retries, not crash replay. */
			retries?: number | false;
			timeout?: number;
			input?: unknown;
		},
	) => Promise<T>;

	/**
	 * Sleep for a duration. Supports numbers (ms) or strings like "30s", "5m", "1h".
	 */
	sleep: (duration: number | DurationString) => Promise<void>;

	/**
	 * Run multiple steps in parallel.
	 */
	parallel: <T extends readonly (() => Promise<unknown>)[]>(
		name: string,
		fns: T,
	) => Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }>;
}

/**
 * Enhanced workflow context.
 */
export interface EnhancedWorkflowContext<TEnv, TInput> {
	/** Validated workflow input */
	input: TInput;
	/** Cloudflare env bindings */
	env: TEnv;
	/** Unique execution ID */
	executionId: string;
	/** Enhanced step interface */
	step: EnhancedWorkflowStep;
	/** Log workflow progress */
	log: (message: string, data?: unknown) => void;
}

/**
 * OpenAPI configuration.
 */
export interface OpenAPIConfig {
	/** Path to serve OpenAPI spec and UI */
	path: string;
	/** OpenAPI info section */
	info: {
		title: string;
		version: string;
		description?: string;
	};
	/** OpenAPI servers */
	servers?: Array<{ url: string; description?: string }>;
}

/**
 * Re-export types from @meetploy/types for convenience.
 */
export type {
	ExecutionContext,
	FetchHandler,
	MessageHandler,
	WorkflowHandlers,
	Ploy,
};
