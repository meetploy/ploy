import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { verifyAccessToken } from "@/services/auth/index.js";
import { d1Service } from "@/services/d1.js";

import type { ServerTypes } from "@/vars.js";

export const meRoutes = new OpenAPIHono<ServerTypes>();

interface StoredUser {
	id: string;
	email: string;
	email_verified: number;
	created_at: string;
	updated_at: string;
	metadata: string | null;
}

const meRoute = createRoute({
	method: "get",
	path: "/me",
	request: {
		headers: z.object({
			"x-ploy-auth-db": z.string(),
			"x-ploy-auth-secret": z.string(),
			authorization: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						user: z.object({
							id: z.string(),
							email: z.string(),
							emailVerified: z.boolean(),
							createdAt: z.string(),
							updatedAt: z.string(),
							metadata: z.record(z.string(), z.unknown()).nullable(),
						}),
					}),
				},
			},
			description: "Current user info",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
					}),
				},
			},
			description: "Unauthorized",
		},
	},
});

meRoutes.openapi(meRoute, async (c) => {
	const headers = c.req.valid("header");
	const databaseId = headers["x-ploy-auth-db"];
	const jwtSecret = headers["x-ploy-auth-secret"];
	const authHeader = headers.authorization;

	if (!authHeader || !authHeader.startsWith("Bearer ")) {
		throw new HTTPException(401, {
			message: "Missing or invalid authorization header",
		});
	}

	const token = authHeader.slice(7);
	const payload = verifyAccessToken(token, jwtSecret);
	if (!payload) {
		throw new HTTPException(401, {
			message: "Invalid or expired access token",
		});
	}

	// Get user from database
	const users = await d1Service.query<StoredUser>(
		databaseId,
		"SELECT id, email, email_verified, created_at, updated_at, metadata FROM ploy_users WHERE id = ?",
		[payload.sub],
	);

	const user = users[0];
	if (!user) {
		throw new HTTPException(401, { message: "User not found" });
	}

	// Parse metadata
	let metadata: Record<string, unknown> | null = null;
	if (user.metadata) {
		try {
			metadata = JSON.parse(user.metadata) as Record<string, unknown>;
		} catch {
			metadata = null;
		}
	}

	return c.json(
		{
			user: {
				id: user.id,
				email: user.email,
				emailVerified: user.email_verified === 1,
				createdAt: user.created_at,
				updatedAt: user.updated_at,
				metadata,
			},
		},
		200,
	);
});
