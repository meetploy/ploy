import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	SESSION_TOKEN_EXPIRY,
	createSessionToken,
	hashToken,
	verifyPassword,
} from "@/services/auth/index.js";
import { dbService } from "@/services/db.js";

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
	const typedD1Query = (
		dbService as {
			query: (
				databaseId: string,
				sql: string,
				params?: unknown[],
			) => Promise<unknown[]>;
		}
	).query;
	const typedD1Execute = (
		dbService as {
			execute: (
				databaseId: string,
				sql: string,
				params?: unknown[],
			) => Promise<void>;
		}
	).execute;
	const users = (await typedD1Query(
		databaseId,
		"SELECT * FROM ploy_users WHERE email = ?",
		[email.toLowerCase()],
	)) as StoredUser[];
	const user = users[0] as StoredUser | undefined;
	if (!user) {
		throw new HTTPException(401, { message: "Invalid credentials" });
	}

	// Verify password
	const typedVerifyPassword = verifyPassword as (
		password: string,
		hash: string,
	) => Promise<boolean>;
	const isValid: boolean = await typedVerifyPassword(
		password,
		user.password_hash,
	);
	if (!isValid) {
		throw new HTTPException(401, { message: "Invalid credentials" });
	}

	// Create session token
	const typedCreateSessionToken = createSessionToken as (
		userId: string,
		email: string,
		secret: string,
	) => { token: string; sessionId: string; expiresAt: Date };
	const typedHashToken = hashToken as (token: string) => string;
	const {
		token: sessionToken,
		sessionId,
		expiresAt,
	} = typedCreateSessionToken(user.id, user.email, jwtSecret);

	// Store session
	const sessionTokenHash: string = typedHashToken(sessionToken);
	const now = new Date().toISOString();
	await typedD1Execute(
		databaseId,
		`INSERT INTO ploy_sessions (id, user_id, token_hash, expires_at, created_at)
		 VALUES (?, ?, ?, ?, ?)`,
		[sessionId, user.id, sessionTokenHash, expiresAt.toISOString(), now],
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

	// Set HttpOnly cookie for session
	setCookie(c, "ploy_session" as string, sessionToken, {
		httpOnly: true,
		secure: process.env.NODE_ENV === "production",
		sameSite: "Lax",
		path: "/",
		maxAge: SESSION_TOKEN_EXPIRY,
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
