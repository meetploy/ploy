import { OpenAPIHono } from "@hono/zod-openapi";

import { db } from "@ploy/db";

import { apiAuth } from "./config.js";

import type { ServerTypes } from "@/vars.js";

// Create a Hono app for auth routes
export const authHandler = new OpenAPIHono<ServerTypes>();

authHandler.use("*", async (c, next) => {
	// Check for Bearer token first (cross-domain auth)
	const authHeader = c.req.header("Authorization");
	if (authHeader?.startsWith("Bearer ")) {
		const token = authHeader.slice(7);

		const session = await db.query.session.findFirst({
			where: {
				token,
				expiresAt: { gt: new Date() },
			},
		});

		if (session) {
			const user = await db.query.user.findFirst({
				where: { id: session.userId },
			});

			if (user) {
				// Map to the expected user type (excluding onboardingCompleted)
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
				return await next();
			}
		}
	}

	// Fall back to cookie-based auth
	const session = await apiAuth.api.getSession({ headers: c.req.raw.headers });

	if (!session) {
		c.set("user", null);
		c.set("session", null);
		return await next();
	}

	c.set("user", session.user);
	c.set("session", session.session);
	return await next();
});

authHandler.on(["POST", "GET"], "/auth/*", (c) => {
	return apiAuth.handler(c.req.raw);
});
