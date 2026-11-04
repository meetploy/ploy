/**
 * Built-in middleware utilities for @meetploy/start.
 */

import type { Middleware, MiddlewareContext, NextFunction } from "./types.js";

/**
 * CORS configuration options.
 */
export interface CorsOptions {
	/** Allowed origins. Use "*" for all origins, or specify specific origins. */
	origin?: string | string[] | ((origin: string) => boolean);
	/** Allowed HTTP methods */
	methods?: string[];
	/** Allowed headers */
	allowedHeaders?: string[];
	/** Exposed headers */
	exposedHeaders?: string[];
	/** Allow credentials */
	credentials?: boolean;
	/** Max age for preflight cache (in seconds) */
	maxAge?: number;
}

/**
 * Build CORS headers from options.
 */
function buildCorsHeaders(
	options: CorsOptions,
	requestOrigin?: string,
): Headers {
	const headers = new Headers();

	// Origin
	if (options.origin === "*") {
		headers.set("Access-Control-Allow-Origin", "*");
	} else if (typeof options.origin === "string") {
		headers.set("Access-Control-Allow-Origin", options.origin);
	} else if (Array.isArray(options.origin) && requestOrigin) {
		if (options.origin.includes(requestOrigin)) {
			headers.set("Access-Control-Allow-Origin", requestOrigin);
		}
	} else if (typeof options.origin === "function" && requestOrigin) {
		if (options.origin(requestOrigin)) {
			headers.set("Access-Control-Allow-Origin", requestOrigin);
		}
	}

	// Methods
	if (options.methods) {
		headers.set("Access-Control-Allow-Methods", options.methods.join(", "));
	}

	// Allowed headers
	if (options.allowedHeaders) {
		headers.set(
			"Access-Control-Allow-Headers",
			options.allowedHeaders.join(", "),
		);
	}

	// Exposed headers
	if (options.exposedHeaders) {
		headers.set(
			"Access-Control-Expose-Headers",
			options.exposedHeaders.join(", "),
		);
	}

	// Credentials
	if (options.credentials) {
		headers.set("Access-Control-Allow-Credentials", "true");
	}

	// Max age
	if (options.maxAge !== undefined) {
		headers.set("Access-Control-Max-Age", options.maxAge.toString());
	}

	return headers;
}

/**
 * Add CORS headers to a response.
 */
function addCorsHeaders(response: Response, corsHeaders: Headers): Response {
	const newHeaders = new Headers(response.headers);
	corsHeaders.forEach((value, key) => {
		newHeaders.set(key, value);
	});

	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers: newHeaders,
	});
}

/**
 * CORS middleware.
 *
 * @example
 * ```typescript
 * import { ploy, cors } from "@meetploy/start";
 *
 * const app = ploy<Env>()
 *   .use(cors({
 *     origin: "https://example.com",
 *     methods: ["GET", "POST"],
 *     credentials: true,
 *   }))
 *   .get("/api/data", { response: dataSchema }, async (ctx) => {
 *     return { data: "Hello" };
 *   });
 * ```
 */
export function cors(options: CorsOptions = {}): Middleware {
	const defaultOptions: CorsOptions = {
		origin: "*",
		methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
		allowedHeaders: ["Content-Type", "Authorization"],
		...options,
	};

	return async (
		ctx: MiddlewareContext<unknown, unknown>,
		next: NextFunction,
	) => {
		const requestOrigin = ctx.request.headers.get("Origin") ?? undefined;
		const corsHeaders = buildCorsHeaders(defaultOptions, requestOrigin);

		// Handle preflight requests
		if (ctx.request.method === "OPTIONS") {
			return new Response(null, {
				status: 204,
				headers: corsHeaders,
			});
		}

		// Execute handler and add CORS headers to response
		const response = await next();
		return addCorsHeaders(response, corsHeaders);
	};
}

/**
 * Logger middleware options.
 */
export interface LoggerOptions {
	/** Custom log function. Defaults to console.log */
	log?: (message: string) => void;
	/** Include response time */
	timing?: boolean;
}

/**
 * Request logging middleware.
 *
 * @example
 * ```typescript
 * import { ploy, logger } from "@meetploy/start";
 *
 * const app = ploy<Env>()
 *   .use(logger({ timing: true }))
 *   .get("/api/data", { response: dataSchema }, async (ctx) => {
 *     return { data: "Hello" };
 *   });
 * ```
 */
export function logger(options: LoggerOptions = {}): Middleware {
	// eslint-disable-next-line no-console
	const log = options.log ?? console.log;
	const timing = options.timing ?? true;

	return async (
		ctx: MiddlewareContext<unknown, unknown>,
		next: NextFunction,
	) => {
		const start = timing ? Date.now() : 0;
		const url = new URL(ctx.request.url);

		try {
			const response = await next();
			const duration = timing ? Date.now() - start : 0;
			const timingStr = timing ? ` ${String(duration)}ms` : "";

			log(
				`${ctx.request.method} ${url.pathname} ${String(response.status)}${timingStr}`,
			);

			return response;
		} catch (error) {
			const duration = timing ? Date.now() - start : 0;
			const timingStr = timing ? ` ${String(duration)}ms` : "";

			log(`${ctx.request.method} ${url.pathname} ERROR${timingStr}`);
			throw error;
		}
	};
}

/**
 * Authentication middleware factory.
 * Validates a token and adds user to state.
 *
 * @example
 * ```typescript
 * import { ploy, auth } from "@meetploy/start";
 *
 * const app = ploy<Env>()
 *   .use(auth(async (token) => {
 *     const user = await validateToken(token);
 *     return user; // or null if invalid
 *   }))
 *   .get("/api/me", { response: userSchema }, async (ctx) => {
 *     // ctx.state.user is typed
 *     return { user: ctx.state.user };
 *   });
 * ```
 */
export function auth<TUser>(
	validate: (token: string) => TUser | null | Promise<TUser | null>,
): Middleware<unknown, unknown, { user: TUser }> {
	return async (ctx, next) => {
		const authHeader = ctx.request.headers.get("Authorization");

		if (!authHeader) {
			return new Response(
				JSON.stringify({
					error: "Unauthorized",
					message: "Missing Authorization header",
				}),
				{
					status: 401,
					headers: { "Content-Type": "application/json" },
				},
			);
		}

		const token = authHeader.replace(/^Bearer\s+/i, "");

		if (!token) {
			return new Response(
				JSON.stringify({
					error: "Unauthorized",
					message: "Invalid Authorization header format",
				}),
				{
					status: 401,
					headers: { "Content-Type": "application/json" },
				},
			);
		}

		const user = await validate(token);

		if (!user) {
			return new Response(
				JSON.stringify({
					error: "Unauthorized",
					message: "Invalid or expired token",
				}),
				{
					status: 401,
					headers: { "Content-Type": "application/json" },
				},
			);
		}

		ctx.set("user", user);
		return await next();
	};
}

/**
 * Rate limiting options.
 */
export interface RateLimitOptions {
	/** Maximum requests per window */
	max: number;
	/** Window size in milliseconds */
	windowMs: number;
	/** Key generator function (defaults to IP-based) */
	keyGenerator?: (ctx: MiddlewareContext<unknown, unknown>) => string;
	/** Custom message for rate limit exceeded */
	message?: string;
}

/**
 * Simple in-memory rate limiter, keyed by client IP by default.
 * Note: This only works for single-instance deployments.
 * For production, use Cloudflare's built-in rate limiting or D1/KV for state.
 *
 * @example
 * ```typescript
 * import { ploy, rateLimit } from "@meetploy/start";
 *
 * const app = ploy<Env>()
 *   .use(rateLimit({
 *     max: 100,
 *     windowMs: 60000, // 1 minute
 *   }))
 *   .get("/api/data", { response: dataSchema }, async (ctx) => {
 *     return { data: "Hello" };
 *   });
 * ```
 */
export function rateLimit(options: RateLimitOptions): Middleware {
	const { max, windowMs, message = "Too many requests" } = options;
	const keyGenerator =
		options.keyGenerator ??
		// On Ploy the handler sets X-Real-IP to the address the edge observed;
		// CF-Connecting-IP keeps the key meaningful when deployed elsewhere.
		((ctx) =>
			ctx.request.headers.get("X-Real-IP") ??
			ctx.request.headers.get("CF-Connecting-IP") ??
			"unknown");

	// In-memory store (resets on worker restart)
	const store = new Map<string, { count: number; resetTime: number }>();

	return async (ctx, next) => {
		const key = keyGenerator(ctx);
		const now = Date.now();

		let record = store.get(key);

		if (!record || now > record.resetTime) {
			record = { count: 0, resetTime: now + windowMs };
			store.set(key, record);
		}

		record.count++;

		if (record.count > max) {
			return new Response(
				JSON.stringify({ error: "Rate limit exceeded", message }),
				{
					status: 429,
					headers: {
						"Content-Type": "application/json",
						"Retry-After": Math.ceil(
							(record.resetTime - now) / 1000,
						).toString(),
					},
				},
			);
		}

		return await next();
	};
}
