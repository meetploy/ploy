import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { hashToken, verifyRefreshToken } from "@/services/auth/index.js";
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
					schema: z.object({
						refreshToken: z.string(),
					}),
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
		400: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
					}),
				},
			},
			description: "Invalid token",
		},
	},
});

signoutRoutes.openapi(signoutRoute, async (c) => {
	const { refreshToken } = c.req.valid("json");
	const headers = c.req.valid("header");
	const databaseId = headers["x-ploy-auth-db"];
	const jwtSecret = headers["x-ploy-auth-secret"];

	// Verify the refresh token
	const payload = verifyRefreshToken(refreshToken, jwtSecret);
	if (!payload) {
		throw new HTTPException(400, { message: "Invalid refresh token" });
	}

	// Revoke the refresh token by marking it as revoked
	const tokenHash = hashToken(refreshToken);
	await d1Service.execute(
		databaseId,
		"UPDATE ploy_refresh_tokens SET revoked = 1 WHERE token_hash = ?",
		[tokenHash],
	);

	return c.json({ success: true }, 200);
});
