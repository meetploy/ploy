import { OpenAPIHono } from "@hono/zod-openapi";

import { db } from "@meetploy/db";

import { apiAuth } from "./config.js";

import type { ServerTypes } from "@/vars.js";

// Create a Hono app for auth routes
export const authHandler = new OpenAPIHono<ServerTypes>();

authHandler.use("*", async (c, next) => {
	// First, check for Bearer token in Authorization header (CLI auth)
	const authHeader = c.req.header("authorization");
	if (authHeader?.startsWith("Bearer ")) {
		const token = authHeader.slice(7);

		// Look up session by token directly
		const session = await db.query.session.findFirst({
			where: {
				token,
			},
		});

		if (session && session.expiresAt > new Date()) {
			const user = await db.query.user.findFirst({
				where: {
					id: session.userId,
				},
			});

			if (user) {
				// Cast to match better-auth's expected user type
				c.set("user", {
					id: user.id,
					name: user.name ?? "",
					email: user.email,
					emailVerified: user.emailVerified,
					createdAt: user.createdAt,
					updatedAt: user.updatedAt,
					image: user.image,
				});
				c.set("session", session);
				await next();
				return;
			}
		}
	}

	// Fall back to cookie-based session (web UI auth)
	const session = await apiAuth.api.getSession({ headers: c.req.raw.headers });

	if (!session) {
		c.set("user", null);
		c.set("session", null);
		await next();
		return;
	}

	c.set("user", session.user);
	c.set("session", session.session);
	await next();
});

authHandler.on(["POST", "GET"], "/auth/*", (c) => {
	return apiAuth.handler(c.req.raw);
});
