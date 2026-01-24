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
	hashPassword,
	hashToken,
	validateEmail,
	validatePasswordStrength,
} from "@/services/auth/index.js";
import { d1Service } from "@/services/d1.js";

import type { ServerTypes } from "@/vars.js";

export const signupRoutes = new OpenAPIHono<ServerTypes>();

const signupRoute = createRoute({
	method: "post",
	path: "/signup",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						email: z.string(),
						password: z.string(),
						metadata: z.record(z.string(), z.unknown()).optional(),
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
			description: "User created successfully",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
					}),
				},
			},
			description: "Invalid request",
		},
		409: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
					}),
				},
			},
			description: "User already exists",
		},
	},
});

signupRoutes.openapi(signupRoute, async (c) => {
	const { email, password, metadata } = c.req.valid("json");
	const headers = c.req.valid("header");
	const databaseId = headers["x-ploy-auth-db"];
	const jwtSecret = headers["x-ploy-auth-secret"];

	// Validate email
	const emailError = validateEmail(email);
	if (emailError) {
		throw new HTTPException(400, { message: emailError });
	}

	// Validate password
	const passwordError = validatePasswordStrength(password);
	if (passwordError) {
		throw new HTTPException(400, { message: passwordError });
	}

	// Check if user already exists
	const existingUser = await d1Service.query<{ id: string }>(
		databaseId,
		"SELECT id FROM ploy_users WHERE email = ?",
		[email.toLowerCase()],
	);

	if (existingUser.length > 0) {
		throw new HTTPException(409, { message: "User already exists" });
	}

	// Hash password
	const passwordHash = await hashPassword(password);

	// Create user
	const userId = id();
	const now = new Date().toISOString();

	await d1Service.execute(
		databaseId,
		`INSERT INTO ploy_users (id, email, password_hash, created_at, updated_at, metadata)
		 VALUES (?, ?, ?, ?, ?, ?)`,
		[
			userId,
			email.toLowerCase(),
			passwordHash,
			now,
			now,
			metadata ? JSON.stringify(metadata) : null,
		],
	);

	// Create tokens
	const accessToken = createAccessToken(userId, email.toLowerCase(), jwtSecret);
	const {
		token: refreshToken,
		tokenId,
		expiresAt,
	} = createRefreshToken(userId, email.toLowerCase(), jwtSecret);

	// Store refresh token
	const refreshTokenHash = hashToken(refreshToken);
	await d1Service.execute(
		databaseId,
		`INSERT INTO ploy_refresh_tokens (id, user_id, token_hash, expires_at, created_at)
		 VALUES (?, ?, ?, ?, ?)`,
		[tokenId, userId, refreshTokenHash, expiresAt.toISOString(), now],
	);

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
				id: userId,
				email: email.toLowerCase(),
				emailVerified: false,
				createdAt: now,
				metadata: metadata ?? null,
			},
		},
		200,
	);
});
