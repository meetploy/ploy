import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { deleteCookie, getCookie } from "hono/cookie";
import { z } from "zod";

import { hashToken, verifySessionToken } from "@/services/auth/index.js";
import { d1Service } from "@/services/d1.js";

import type { ServerTypes } from "@/vars.js";

export const signoutRoutes = new OpenAPIHono<ServerTypes>();

const signoutRoute = createRoute({
	method: "post",
	path: "/signout",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({}),
				},
			},
		},
		headers: z.object({
			"x-ploy-auth-db": z.string(),
			"x-ploy-auth-secret": z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						success: z.boolean(),
					}),
				},
			},
			description: "Sign out successful",
		},
	},
});

signoutRoutes.openapi(signoutRoute, async (c) => {
	const headers = c.req.valid("header");
	const databaseId = headers["x-ploy-auth-db"];
	const jwtSecret = headers["x-ploy-auth-secret"];

	// Get session token from cookie
	const sessionToken = getCookie(c, "ploy_session");

	if (sessionToken) {
		// Verify the session token
		const payload = verifySessionToken(sessionToken, jwtSecret);
		if (payload) {
			// Revoke the session by marking it as revoked
			const tokenHash = hashToken(sessionToken);
			await d1Service.execute(
				databaseId,
				"UPDATE ploy_sessions SET revoked = 1 WHERE token_hash = ?",
				[tokenHash],
			);
		}
	}

	// Clear session cookie
	deleteCookie(c, "ploy_session", { path: "/" });

	return c.json({ success: true }, 200);
});
