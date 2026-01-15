/**
 * HTTP Router with pattern matching and validation.
 */

import type {
	RouteDefinition,
	RouteContext,
	Middleware,
	MiddlewareContext,
} from "./types.js";
import type { ExecutionContext } from "@meetploy/types";

/**
 * Pattern matcher result.
 */
interface MatchResult {
	matched: boolean;
	params: Record<string, string>;
}

/**
 * Convert route path to regex pattern.
 * E.g., "/users/:id/posts/:postId" -> /^\/users\/([^/]+)\/posts\/([^/]+)$/
 */
function pathToRegex(path: string): { regex: RegExp; paramNames: string[] } {
	const paramNames: string[] = [];
	const regexStr = path
		.replace(/:[^/]+/g, (match) => {
			paramNames.push(match.slice(1));
			return "([^/]+)";
		})
		.replace(/\//g, "\\/");

	return {
		regex: new RegExp(`^${regexStr}$`),
		paramNames,
	};
}

/**
 * Match a URL path against a route pattern.
 */
function matchPath(pattern: string, path: string): MatchResult {
	const { regex, paramNames } = pathToRegex(pattern);
	const match = path.match(regex);

	if (!match) {
		return { matched: false, params: {} };
	}

	const params: Record<string, string> = {};
	paramNames.forEach((name, index) => {
		params[name] = decodeURIComponent(match[index + 1]);
	});

	return { matched: true, params };
}

/**
 * Parse query string into object.
 */
function parseQuery(searchParams: URLSearchParams): Record<string, string> {
	const query: Record<string, string> = {};
	searchParams.forEach((value, key) => {
		query[key] = value;
	});
	return query;
}

/**
 * Create response helper functions.
 */
function createResponseHelpers() {
	return {
		json: <T>(data: T, status = 200): Response => {
			return new Response(JSON.stringify(data), {
				status,
				headers: { "Content-Type": "application/json" },
			});
		},
		text: (data: string, status = 200): Response => {
			return new Response(data, {
				status,
				headers: { "Content-Type": "text/plain" },
			});
		},
		html: (data: string, status = 200): Response => {
			return new Response(data, {
				status,
				headers: { "Content-Type": "text/html" },
			});
		},
		redirect: (url: string, status: 301 | 302 | 307 | 308 = 302): Response => {
			return new Response(null, {
				status,
				headers: { Location: url },
			});
		},
	};
}

/**
 * HTTP Router class.
 */
export class Router<TEnv, TState> {
	public constructor(
		private routes: RouteDefinition[],
		private middleware: Middleware<TEnv, TState>[],
	) {}

	/**
	 * Handle an incoming request.
	 */
	public async handle(
		request: Request,
		env: TEnv,
		executionCtx: ExecutionContext,
		state: TState,
	): Promise<Response> {
		const url = new URL(request.url);
		const method = request.method.toUpperCase();
		const path = url.pathname;

		// Find matching route
		for (const route of this.routes) {
			if (route.method !== method) {
				continue;
			}

			const match = matchPath(route.path, path);
			if (!match.matched) {
				continue;
			}

			// Build middleware chain
			const runHandler = async (): Promise<Response> => {
				return await this.executeRoute(
					route,
					match.params,
					request,
					env,
					executionCtx,
					state,
					url,
				);
			};

			// Execute middleware chain
			if (this.middleware.length === 0) {
				return await runHandler();
			}

			return await this.executeMiddlewareChain(
				request,
				env,
				executionCtx,
				state,
				runHandler,
			);
		}

		// No route matched
		return new Response(JSON.stringify({ error: "Not Found" }), {
			status: 404,
			headers: { "Content-Type": "application/json" },
		});
	}

	/**
	 * Execute the middleware chain.
	 */
	private async executeMiddlewareChain(
		request: Request,
		env: TEnv,
		executionCtx: ExecutionContext,
		state: TState,
		finalHandler: () => Promise<Response>,
	): Promise<Response> {
		let currentState = state as Record<string, unknown>;

		const middlewareCtx: MiddlewareContext<TEnv, TState> = {
			request,
			env,
			state: state,
			ctx: executionCtx,
			set: <K extends string, V>(key: K, value: V) => {
				currentState[key] = value;
			},
		};

		// Build the middleware chain from right to left
		let next = finalHandler;

		for (let i = this.middleware.length - 1; i >= 0; i--) {
			const mw = this.middleware[i];
			const currentNext = next;
			next = async () => {
				// Update state reference before each middleware call
				middlewareCtx.state = currentState as TState;
				return await mw(middlewareCtx, currentNext);
			};
		}

		return await next();
	}

	/**
	 * Execute a matched route.
	 */
	private async executeRoute(
		route: RouteDefinition,
		rawParams: Record<string, string>,
		request: Request,
		env: TEnv,
		executionCtx: ExecutionContext,
		state: TState,
		url: URL,
	): Promise<Response> {
		const { config, handler } = route;
		const helpers = createResponseHelpers();

		// Validate path params
		let params: unknown = rawParams;
		if (config.params) {
			const result = config.params.safeParse(rawParams);
			if (!result.success) {
				return helpers.json(
					{ error: "Invalid path parameters", details: result.error.flatten() },
					400,
				);
			}
			params = result.data;
		}

		// Validate query params
		const rawQuery = parseQuery(url.searchParams);
		let query: unknown = rawQuery;
		if (config.query) {
			const result = config.query.safeParse(rawQuery);
			if (!result.success) {
				return helpers.json(
					{
						error: "Invalid query parameters",
						details: result.error.flatten(),
					},
					400,
				);
			}
			query = result.data;
		}

		// Validate body for applicable methods
		let body: unknown;
		if (config.body && ["POST", "PUT", "PATCH"].includes(route.method)) {
			try {
				const rawBody = await request.json();
				const result = config.body.safeParse(rawBody);
				if (!result.success) {
					return helpers.json(
						{ error: "Invalid request body", details: result.error.flatten() },
						400,
					);
				}
				body = result.data;
			} catch {
				return helpers.json({ error: "Invalid JSON body" }, 400);
			}
		}

		// Build route context
		const ctx: RouteContext<TEnv, TState, unknown, unknown, unknown> = {
			request,
			env,
			ctx: executionCtx,
			state,
			params,
			query,
			body,
			...helpers,
		};

		// Execute handler
		try {
			const result = await handler(ctx);

			// If handler returns a Response, use it directly
			if (result instanceof Response) {
				return result;
			}

			// Validate response if schema exists
			if (config.response) {
				const validationResult = config.response.safeParse(result);
				if (!validationResult.success) {
					// eslint-disable-next-line no-console
					console.error("Response validation failed:", validationResult.error);
					return helpers.json({ error: "Internal server error" }, 500);
				}
				return helpers.json(validationResult.data);
			}

			// Return result as JSON
			return helpers.json(result);
		} catch (error) {
			// eslint-disable-next-line no-console
			console.error("Route handler error:", error);
			return helpers.json(
				{
					error:
						error instanceof Error ? error.message : "Internal server error",
				},
				500,
			);
		}
	}
}
