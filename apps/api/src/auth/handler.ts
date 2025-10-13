import { OpenAPIHono } from "@hono/zod-openapi";

import { apiAuth } from "@ploy/auth";

import type { ServerTypes } from "@/vars.js";

export const authHandler = new OpenAPIHono<ServerTypes>();

authHandler.use("*", async (c, next) => {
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
