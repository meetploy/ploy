import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { id } from "@steebchen/id";
import { setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	ACCESS_TOKEN_EXPIRY,
	REFRESH_TOKEN_EXPIRY,
	createAccessToken,
	createRefreshToken,
	hashToken,
	verifyPassword,
} from "@/services/auth/index.js";
import { d1Service } from "@/services/d1.js";

import type { ServerTypes } from "@/vars.js";

export const signinRoutes = new OpenAPIHono<ServerTypes>();

interface StoredUser {
	id: string;
	email: string;
	email_verified: number;
	password_hash: string;
	created_at: string;
	updated_at: string;
	metadata: string | null;
}

const signinRoute = createRoute({
	method: "post",
	path: "/signin",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						email: z.string(),
						password: z.string(),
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
						user: z.object({
							id: z.string(),
							email: z.string(),
							emailVerified: z.boolean(),
							createdAt: z.string(),
							metadata: z.record(z.string(), z.unknown()).nullable(),
						}),
					}),
				},
			},
			description: "Sign in successful",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
					}),
				},
			},
			description: "Invalid credentials",
		},
	},
});

signinRoutes.openapi(signinRoute, async (c) => {
	const { email, password } = c.req.valid("json");
	const headers = c.req.valid("header");
	const databaseId = headers["x-ploy-auth-db"];
	const jwtSecret = headers["x-ploy-auth-secret"];

	// Find user
	const users = await d1Service.query<StoredUser>(
		databaseId,
		"SELECT * FROM ploy_users WHERE email = ?",
		[email.toLowerCase()],
	);

	const user = users[0];
	if (!user) {
		throw new HTTPException(401, { message: "Invalid credentials" });
	}

	// Verify password
	const isValid = await verifyPassword(password, user.password_hash);
	if (!isValid) {
		throw new HTTPException(401, { message: "Invalid credentials" });
	}

	// Create tokens
	const accessToken = createAccessToken(user.id, user.email, jwtSecret);
	const { token: refreshToken, expiresAt } = createRefreshToken(
		user.id,
		user.email,
		jwtSecret,
	);

	// Store refresh token
	const refreshTokenHash = hashToken(refreshToken);
	const now = new Date().toISOString();
	await d1Service.execute(
		databaseId,
		`INSERT INTO ploy_refresh_tokens (id, user_id, token_hash, expires_at, created_at)
		 VALUES (?, ?, ?, ?, ?)`,
		[id(), user.id, refreshTokenHash, expiresAt.toISOString(), now],
	);

	// Parse metadata
	let metadata: Record<string, unknown> | null = null;
	if (user.metadata) {
		try {
			metadata = JSON.parse(user.metadata) as Record<string, unknown>;
		} catch {
			metadata = null;
		}
	}

	// Set HttpOnly cookies for tokens
	setCookie(c, "ploy_access_token", accessToken, {
		httpOnly: true,
		secure: process.env.NODE_ENV === "production",
		sameSite: "Lax",
		path: "/",
		maxAge: ACCESS_TOKEN_EXPIRY,
	});

	setCookie(c, "ploy_refresh_token", refreshToken, {
		httpOnly: true,
		secure: process.env.NODE_ENV === "production",
		sameSite: "Lax",
		path: "/",
		maxAge: REFRESH_TOKEN_EXPIRY,
	});

	return c.json(
		{
			user: {
				id: user.id,
				email: user.email,
				emailVerified: user.email_verified === 1,
				createdAt: user.created_at,
				metadata,
			},
		},
		200,
	);
});
