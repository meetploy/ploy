import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { id } from "@steebchen/id";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	createAccessToken,
	createRefreshToken,
	hashToken,
	verifyRefreshToken,
} from "@/services/auth/index.js";
import { d1Service } from "@/services/d1.js";

import type { ServerTypes } from "@/vars.js";

export const refreshRoutes = new OpenAPIHono<ServerTypes>();

interface StoredRefreshToken {
	id: string;
	user_id: string;
	token_hash: string;
	expires_at: string;
	created_at: string;
	revoked: number;
}

interface StoredUser {
	id: string;
	email: string;
}

const refreshRoute = createRoute({
	method: "post",
	path: "/refresh",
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
						accessToken: z.string(),
						refreshToken: z.string(),
					}),
				},
			},
			description: "Tokens refreshed successfully",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
					}),
				},
			},
			description: "Invalid or expired refresh token",
		},
	},
});

refreshRoutes.openapi(refreshRoute, async (c) => {
	const { refreshToken: oldRefreshToken } = c.req.valid("json");
	const headers = c.req.valid("header");
	const databaseId = headers["x-ploy-auth-db"];
	const jwtSecret = headers["x-ploy-auth-secret"];

	// Verify the refresh token JWT
	const payload = verifyRefreshToken(oldRefreshToken, jwtSecret);
	if (!payload) {
		throw new HTTPException(401, { message: "Invalid refresh token" });
	}

	// Check if token exists and is not revoked
	const tokenHash = hashToken(oldRefreshToken);
	const storedTokens = await d1Service.query<StoredRefreshToken>(
		databaseId,
		"SELECT * FROM ploy_refresh_tokens WHERE token_hash = ? AND revoked = 0",
		[tokenHash],
	);

	const storedToken = storedTokens[0];
	if (!storedToken) {
		throw new HTTPException(401, { message: "Refresh token has been revoked" });
	}

	// Check if token is expired in database
	if (new Date(storedToken.expires_at) < new Date()) {
		throw new HTTPException(401, { message: "Refresh token has expired" });
	}

	// Get user info
	const users = await d1Service.query<StoredUser>(
		databaseId,
		"SELECT id, email FROM ploy_users WHERE id = ?",
		[payload.sub],
	);

	const user = users[0];
	if (!user) {
		throw new HTTPException(401, { message: "User not found" });
	}

	// Revoke the old refresh token
	await d1Service.execute(
		databaseId,
		"UPDATE ploy_refresh_tokens SET revoked = 1 WHERE token_hash = ?",
		[tokenHash],
	);

	// Create new tokens
	const accessToken = createAccessToken(user.id, user.email, jwtSecret);
	const { token: newRefreshToken, expiresAt } = createRefreshToken(
		user.id,
		user.email,
		jwtSecret,
	);

	// Store new refresh token
	const newTokenHash = hashToken(newRefreshToken);
	const now = new Date().toISOString();
	await d1Service.execute(
		databaseId,
		`INSERT INTO ploy_refresh_tokens (id, user_id, token_hash, expires_at, created_at)
		 VALUES (?, ?, ?, ?, ?)`,
		[id(), user.id, newTokenHash, expiresAt.toISOString(), now],
	);

	return c.json(
		{
			accessToken,
			refreshToken: newRefreshToken,
		},
		200,
	);
});
