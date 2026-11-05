/**
 * PloyWorker - Main builder class with Elysia-style method chaining.
 * Types flow through automatically via generics.
 */

import { generateOpenAPIDocument, serveSwaggerUI } from "./openapi/index.js";
import { buildMessageHandler } from "./queue.js";
import { Router } from "./router.js";
import { buildWorkflowHandlers } from "./workflow.js";

import type {
	HTTPMethod,
	RouteConfig,
	RouteDefinition,
	RouteHandlerFn,
	StateFactory,
	Middleware,
	QueueConfig,
	QueueDefinition,
	WorkflowConfig,
	WorkflowDefinition,
	WorkflowHandlerFn,
	OpenAPIConfig,
	RouteContext,
	QueueContext,
	EnhancedWorkflowContext,
} from "./types.js";
import type {
	AuthHooks,
	PloyHandler,
	FetchHandler,
	ExecutionContext,
	ScheduledEvent,
	ScheduledHandler,
} from "@meetploy/types";
import type { z } from "zod";

/**
 * Route type for type accumulation.
 */
interface RouteType<TParams, TQuery, TBody, TResponse> {
	params: TParams;
	query: TQuery;
	body: TBody;
	response: TResponse;
}

/**
 * PloyWorker builder class.
 * Each method returns a new type with accumulated generics for full type inference.
 */
export class PloyWorker<
	TEnv = object,
	TState = object,
	TRoutes extends Record<string, unknown> = Record<string, never>,
	TQueues extends Record<string, unknown> = Record<string, never>,
	TWorkflows extends Record<string, unknown> = Record<string, never>,
> {
	private _routes: RouteDefinition[] = [];
	private _queues: Map<string, QueueDefinition> = new Map();
	private _workflows: Map<string, WorkflowDefinition> = new Map();
	private _scheduledHandler: ScheduledHandler<TEnv> | null = null;
	private _authHooks: AuthHooks<TEnv> | null = null;
	private _middleware: Middleware<TEnv, TState>[] = [];
	private _stateFactories: Array<StateFactory<TEnv, object>> = [];
	private _openapi: OpenAPIConfig | null = null;

	/**
	 * Add a state factory that derives state from env and request.
	 * State accumulates via TypeScript intersection.
	 */
	public state<TNewState extends object>(
		factory: (ctx: {
			env: unknown;
			request: Request;
		}) => TNewState | Promise<TNewState>,
	): PloyWorker<TEnv, TState & TNewState, TRoutes, TQueues, TWorkflows> {
		this._stateFactories.push(factory as StateFactory<TEnv, object>);
		return this as unknown as PloyWorker<
			TEnv,
			TState & TNewState,
			TRoutes,
			TQueues,
			TWorkflows
		>;
	}

	/**
	 * Add global middleware.
	 */
	public use<TNewState extends object = object>(
		middleware: Middleware<TEnv, TState, TNewState>,
	): PloyWorker<TEnv, TState & TNewState, TRoutes, TQueues, TWorkflows> {
		this._middleware.push(middleware as Middleware<TEnv, TState>);
		return this as unknown as PloyWorker<
			TEnv,
			TState & TNewState,
			TRoutes,
			TQueues,
			TWorkflows
		>;
	}

	/**
	 * Enable OpenAPI documentation.
	 */
	public openapi(config: OpenAPIConfig): this {
		this._openapi = config;
		return this;
	}

	/**
	 * Define a route with full configuration.
	 */
	public route<
		TPath extends string,
		TMethod extends HTTPMethod,
		TParams extends z.ZodType,
		TQuery extends z.ZodType,
		TBody extends z.ZodType,
		TResponse extends z.ZodType,
	>(
		method: TMethod,
		path: TPath,
		config: RouteConfig<TParams, TQuery, TBody, TResponse>,
		handler: (
			ctx: RouteContext<
				TEnv,
				TState,
				z.infer<TParams>,
				z.infer<TQuery>,
				z.infer<TBody>
			>,
		) => z.infer<TResponse> | Promise<z.infer<TResponse>>,
	): PloyWorker<
		TEnv,
		TState,
		TRoutes &
			Record<
				`${TMethod} ${TPath}`,
				RouteType<
					z.infer<TParams>,
					z.infer<TQuery>,
					z.infer<TBody>,
					z.infer<TResponse>
				>
			>,
		TQueues,
		TWorkflows
	> {
		this._routes.push({
			method,
			path,
			config,
			handler: handler as RouteHandlerFn<
				TEnv,
				TState,
				unknown,
				unknown,
				unknown
			>,
		});
		return this as unknown as PloyWorker<
			TEnv,
			TState,
			TRoutes &
				Record<
					`${TMethod} ${TPath}`,
					RouteType<
						z.infer<TParams>,
						z.infer<TQuery>,
						z.infer<TBody>,
						z.infer<TResponse>
					>
				>,
			TQueues,
			TWorkflows
		>;
	}

	/**
	 * GET route shorthand.
	 */
	public get<
		TPath extends string,
		TParams extends z.ZodType = z.ZodObject<Record<string, never>>,
		TQuery extends z.ZodType = z.ZodObject<Record<string, never>>,
		TResponse extends z.ZodType = z.ZodUnknown,
	>(
		path: TPath,
		config: Omit<RouteConfig<TParams, TQuery, never, TResponse>, "body">,
		handler: (
			ctx: RouteContext<
				TEnv,
				TState,
				z.infer<TParams>,
				z.infer<TQuery>,
				undefined
			>,
		) => z.infer<TResponse> | Promise<z.infer<TResponse>>,
	): PloyWorker<
		TEnv,
		TState,
		TRoutes &
			Record<
				`GET ${TPath}`,
				RouteType<
					z.infer<TParams>,
					z.infer<TQuery>,
					undefined,
					z.infer<TResponse>
				>
			>,
		TQueues,
		TWorkflows
	> {
		return this.route(
			"GET",
			path,
			config as RouteConfig<TParams, TQuery, z.ZodType, TResponse>,
			// Cast for zod v4 type compatibility
			handler as unknown as (
				ctx: RouteContext<
					TEnv,
					TState,
					z.infer<TParams>,
					z.infer<TQuery>,
					z.infer<z.ZodType>
				>,
			) => z.infer<TResponse> | Promise<z.infer<TResponse>>,
		);
	}

	/**
	 * POST route shorthand.
	 */
	public post<
		TPath extends string,
		TParams extends z.ZodType = z.ZodObject<Record<string, never>>,
		TQuery extends z.ZodType = z.ZodObject<Record<string, never>>,
		TBody extends z.ZodType = z.ZodObject<Record<string, never>>,
		TResponse extends z.ZodType = z.ZodUnknown,
	>(
		path: TPath,
		config: RouteConfig<TParams, TQuery, TBody, TResponse>,
		handler: (
			ctx: RouteContext<
				TEnv,
				TState,
				z.infer<TParams>,
				z.infer<TQuery>,
				z.infer<TBody>
			>,
		) => z.infer<TResponse> | Promise<z.infer<TResponse>>,
	): PloyWorker<
		TEnv,
		TState,
		TRoutes &
			Record<
				`POST ${TPath}`,
				RouteType<
					z.infer<TParams>,
					z.infer<TQuery>,
					z.infer<TBody>,
					z.infer<TResponse>
				>
			>,
		TQueues,
		TWorkflows
	> {
		return this.route("POST", path, config, handler);
	}

	/**
	 * PUT route shorthand.
	 */
	public put<
		TPath extends string,
		TParams extends z.ZodType = z.ZodObject<Record<string, never>>,
		TQuery extends z.ZodType = z.ZodObject<Record<string, never>>,
		TBody extends z.ZodType = z.ZodObject<Record<string, never>>,
		TResponse extends z.ZodType = z.ZodUnknown,
	>(
		path: TPath,
		config: RouteConfig<TParams, TQuery, TBody, TResponse>,
		handler: (
			ctx: RouteContext<
				TEnv,
				TState,
				z.infer<TParams>,
				z.infer<TQuery>,
				z.infer<TBody>
			>,
		) => z.infer<TResponse> | Promise<z.infer<TResponse>>,
	): PloyWorker<
		TEnv,
		TState,
		TRoutes &
			Record<
				`PUT ${TPath}`,
				RouteType<
					z.infer<TParams>,
					z.infer<TQuery>,
					z.infer<TBody>,
					z.infer<TResponse>
				>
			>,
		TQueues,
		TWorkflows
	> {
		return this.route("PUT", path, config, handler);
	}

	/**
	 * PATCH route shorthand.
	 */
	public patch<
		TPath extends string,
		TParams extends z.ZodType = z.ZodObject<Record<string, never>>,
		TQuery extends z.ZodType = z.ZodObject<Record<string, never>>,
		TBody extends z.ZodType = z.ZodObject<Record<string, never>>,
		TResponse extends z.ZodType = z.ZodUnknown,
	>(
		path: TPath,
		config: RouteConfig<TParams, TQuery, TBody, TResponse>,
		handler: (
			ctx: RouteContext<
				TEnv,
				TState,
				z.infer<TParams>,
				z.infer<TQuery>,
				z.infer<TBody>
			>,
		) => z.infer<TResponse> | Promise<z.infer<TResponse>>,
	): PloyWorker<
		TEnv,
		TState,
		TRoutes &
			Record<
				`PATCH ${TPath}`,
				RouteType<
					z.infer<TParams>,
					z.infer<TQuery>,
					z.infer<TBody>,
					z.infer<TResponse>
				>
			>,
		TQueues,
		TWorkflows
	> {
		return this.route("PATCH", path, config, handler);
	}

	/**
	 * DELETE route shorthand.
	 */
	public delete<
		TPath extends string,
		TParams extends z.ZodType = z.ZodObject<Record<string, never>>,
		TQuery extends z.ZodType = z.ZodObject<Record<string, never>>,
		TResponse extends z.ZodType = z.ZodUnknown,
	>(
		path: TPath,
		config: Omit<RouteConfig<TParams, TQuery, never, TResponse>, "body">,
		handler: (
			ctx: RouteContext<
				TEnv,
				TState,
				z.infer<TParams>,
				z.infer<TQuery>,
				undefined
			>,
		) => z.infer<TResponse> | Promise<z.infer<TResponse>>,
	): PloyWorker<
		TEnv,
		TState,
		TRoutes &
			Record<
				`DELETE ${TPath}`,
				RouteType<
					z.infer<TParams>,
					z.infer<TQuery>,
					undefined,
					z.infer<TResponse>
				>
			>,
		TQueues,
		TWorkflows
	> {
		return this.route(
			"DELETE",
			path,
			config as RouteConfig<TParams, TQuery, z.ZodType, TResponse>,
			// Cast for zod v4 type compatibility
			handler as unknown as (
				ctx: RouteContext<
					TEnv,
					TState,
					z.infer<TParams>,
					z.infer<TQuery>,
					z.infer<z.ZodType>
				>,
			) => z.infer<TResponse> | Promise<z.infer<TResponse>>,
		);
	}

	/**
	 * Register a typed queue handler.
	 */
	public queue<TName extends string, TPayload extends z.ZodType>(
		name: TName,
		config: QueueConfig<TPayload>,
		handler: (
			ctx: QueueContext<TEnv, TState, z.infer<TPayload>>,
		) => void | Promise<void>,
	): PloyWorker<
		TEnv,
		TState,
		TRoutes,
		TQueues & Record<TName, z.infer<TPayload>>,
		TWorkflows
	> {
		this._queues.set(name, {
			config,
			handler: handler as unknown as (
				ctx: QueueContext<unknown, unknown, unknown>,
			) => void | Promise<void>,
		});
		return this as unknown as PloyWorker<
			TEnv,
			TState,
			TRoutes,
			TQueues & Record<TName, z.infer<TPayload>>,
			TWorkflows
		>;
	}

	/**
	 * Register a typed workflow handler.
	 */
	public workflow<
		TName extends string,
		TInput extends z.ZodType,
		TOutput extends z.ZodType,
	>(
		name: TName,
		config: WorkflowConfig<TInput, TOutput>,
		handler: (
			ctx: EnhancedWorkflowContext<TEnv, z.infer<TInput>>,
		) => Promise<z.infer<TOutput>>,
	): PloyWorker<
		TEnv,
		TState,
		TRoutes,
		TQueues,
		TWorkflows &
			Record<TName, { input: z.infer<TInput>; output: z.infer<TOutput> }>
	> {
		this._workflows.set(name, {
			config,
			handler: handler as WorkflowHandlerFn<TEnv, unknown, unknown>,
		});
		return this as unknown as PloyWorker<
			TEnv,
			TState,
			TRoutes,
			TQueues,
			TWorkflows &
				Record<TName, { input: z.infer<TInput>; output: z.infer<TOutput> }>
		>;
	}

	/**
	 * Register a scheduled (cron) handler.
	 */
	public scheduled(
		handler: (
			event: ScheduledEvent,
			env: TEnv,
			ctx: ExecutionContext,
		) => void | Promise<void>,
	): this {
		this._scheduledHandler = handler as ScheduledHandler<TEnv>;
		return this;
	}

	/**
	 * Register Ploy Auth lifecycle hooks, e.g. `beforeSignUp` and
	 * `afterEmailVerified`. Calling it again replaces the hooks.
	 */
	public auth(hooks: AuthHooks<TEnv>): this {
		this._authHooks = hooks;
		return this;
	}

	/**
	 * Build the final worker export.
	 * Returns `{ fetch, message?, workflows?, scheduled? }` compatible with PloyHandler<TEnv>.
	 */
	public build(): PloyHandler<TEnv> {
		const result: PloyHandler<TEnv> = {
			fetch: this._buildFetchHandler(),
		};

		if (this._queues.size > 0) {
			result.message = this._buildMessageHandler();
		}

		if (this._workflows.size > 0) {
			result.workflows = this._buildWorkflowHandlers();
		}

		if (this._scheduledHandler) {
			result.scheduled = this._scheduledHandler;
		}

		if (this._authHooks) {
			result.auth = this._authHooks;
		}

		return result;
	}

	/**
	 * Build the fetch handler from registered routes.
	 */
	private _buildFetchHandler(): FetchHandler<TEnv> {
		const routes = this._routes;
		const middleware = this._middleware;
		const stateFactories = this._stateFactories;
		const openApiConfig = this._openapi;

		return async (
			request: Request,
			env: TEnv,
			ctx: ExecutionContext,
		): Promise<Response> => {
			// Handle OpenAPI routes
			if (openApiConfig) {
				const url = new URL(request.url);
				const basePath = openApiConfig.path.replace(/\/$/, "");

				if (url.pathname === basePath || url.pathname === `${basePath}/`) {
					const doc = generateOpenAPIDocument(routes, openApiConfig);
					return new Response(JSON.stringify(doc, null, 2), {
						headers: { "Content-Type": "application/json" },
					});
				}

				if (url.pathname === `${basePath}/ui`) {
					return serveSwaggerUI(basePath);
				}
			}

			// Build state from all factories
			let state = {} as TState;
			for (const factory of stateFactories) {
				const newState = await factory({ env, request });
				state = { ...state, ...newState };
			}

			// Route the request
			const router = new Router<TEnv, TState>(routes, middleware);
			return await router.handle(request, env, ctx, state);
		};
	}

	/**
	 * Build the message handler from registered queue handlers.
	 */
	private _buildMessageHandler() {
		const stateFactory: StateFactory<TEnv, TState> | null =
			this._stateFactories.length > 0
				? async (ctx) => {
						let state = {} as TState;
						for (const factory of this._stateFactories) {
							const newState = await factory(ctx);
							state = { ...state, ...newState };
						}
						return state;
					}
				: null;

		return buildMessageHandler<TEnv, TState>(this._queues, stateFactory);
	}

	/**
	 * Build the workflow handlers from registered workflow definitions.
	 */
	private _buildWorkflowHandlers() {
		return buildWorkflowHandlers<TEnv>(this._workflows);
	}
}

/**
 * Factory function for creating a PloyWorker instance.
 * Use this for a clean, chainable API.
 *
 * @example
 * ```typescript
 * const app = ploy<Env>()
 *   .state(withDrizzle("DB", schema))
 *   .get("/users", { response: usersSchema }, async (ctx) => {
 *     return { users: await ctx.state.db.select().from(users) };
 *   })
 *   .build();
 *
 * export default app;
 * ```
 */
export function ploy<TEnv = object>(): PloyWorker<TEnv> {
	return new PloyWorker<TEnv>();
}
