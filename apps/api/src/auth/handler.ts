import { OpenAPIHono } from "@hono/zod-openapi";

import { consumeRateLimit } from "@meetploy/cache";
import { getClientIp } from "@meetploy/shared";
import { checkAuthEmailRateLimit } from "@meetploy/tools/auth";

import { apiAuth } from "./config.js";

import type { ServerTypes } from "@/vars.js";

const EMAIL_PATHS = new Set([
	"/auth/sign-up/email",
	"/auth/request-password-reset",
	"/auth/forget-password",
	"/auth/send-verification-email",
]);

// Create a Hono app for auth routes
export const authHandler = new OpenAPIHono<ServerTypes>().use(
	"/auth/*",
	async (c, next) => {
		if (
			c.req.method === "POST" &&
			EMAIL_PATHS.has(c.req.path.replace(/\/$/, ""))
		) {
			const body: unknown = await c.req.raw
				.clone()
				.json()
				.catch(() => null);
			const email =
				body &&
				typeof body === "object" &&
				"email" in body &&
				typeof body.email === "string"
					? body.email
					: "unknown";
			const result = await checkAuthEmailRateLimit(
				{ hit: (key, limit, window) => consumeRateLimit(key, limit, window) },
				"platform",
				getClientIp(c.req.raw.headers, process.env),
				email,
			);
			if (!result.allowed) {
				c.header("Retry-After", String(result.retryAfter));
				return c.json(
					{
						error: "too_many_requests",
						message: "Too many email requests. Please try again later.",
					},
					429,
				);
			}
		}
		return await next();
	},
);

authHandler.on(["POST", "GET"], "/auth/*", (c) => {
	return apiAuth.handler(c.req.raw);
});
