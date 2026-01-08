import crypto from "crypto";

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { apiAuth as auth } from "@/auth/config.js";

import { db, eq, tables } from "@ploy/db";
import { logger } from "@ploy/logger";

import type { ServerTypes } from "@/vars.js";

const _crossDomainClientId = process.env.CROSS_DOMAIN_CLIENT_ID || "myapp";
const crossDomainClientSecret =
	process.env.CROSS_DOMAIN_CLIENT_SECRET || "dev-secret-change-in-prod";
const crossDomainRedirectUri =
	process.env.CROSS_DOMAIN_REDIRECT_URI ||
	"http://localhost:3003/auth/callback";
const uiUrl = process.env.UI_URL || "http://localhost:3002";

// Token expiry in milliseconds (5 minutes)
const TOKEN_EXPIRY_MS = 5 * 60 * 1000;

function hashToken(token: string): string {
	return crypto.createHash("sha256").update(token).digest("hex");
}

function generateToken(): string {
	return crypto.randomBytes(32).toString("hex");
}

export const crossDomainAuth = new OpenAPIHono<ServerTypes>();

// Middleware to check authentication
crossDomainAuth.use("/authorize", async (c, next) => {
	const session = await auth.api.getSession({ headers: c.req.raw.headers });

	if (session?.user) {
		c.set("user", session.user);
		c.set("session", session.session);
	}

	return await next();
});

// Authorization endpoint - generates one-time code
const authorizeRoute = createRoute({
	method: "get",
	path: "/authorize",
	request: {
		query: z.object({
			redirect_uri: z.string().url(),
			state: z.string().min(1),
		}),
	},
	responses: {
		302: {
			description: "Redirect to callback with code or to login",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
						message: z.string(),
					}),
				},
			},
			description: "Bad request",
		},
	},
});

crossDomainAuth.openapi(authorizeRoute, async (c) => {
	const { redirect_uri, state } = c.req.query();
	const user = c.get("user");

	// Validate redirect_uri matches configured value
	if (redirect_uri !== crossDomainRedirectUri) {
		logger.warn("Cross-domain auth: invalid redirect_uri", {
			provided: redirect_uri,
			expected: crossDomainRedirectUri,
		});
		throw new HTTPException(400, {
			message: "Invalid redirect_uri",
		});
	}

	// If user is not authenticated, redirect to login with return URL
	if (!user) {
		const returnUrl = `/auth/cross-domain/authorize?redirect_uri=${encodeURIComponent(redirect_uri)}&state=${encodeURIComponent(state)}`;
		const loginUrl = `${uiUrl}/login?return_to=${encodeURIComponent(returnUrl)}`;

		return c.redirect(loginUrl, 302);
	}

	// Generate one-time token
	const rawToken = generateToken();
	const hashedToken = hashToken(rawToken);
	const expiresAt = new Date(Date.now() + TOKEN_EXPIRY_MS);

	// Store token in database
	await db.insert(tables.crossDomainAuthToken).values({
		token: hashedToken,
		userId: user.id,
		redirectUri: redirect_uri,
		state,
		expiresAt,
	});

	logger.info("Cross-domain auth: token generated", {
		userId: user.id,
		redirectUri: redirect_uri,
	});

	// Redirect to callback with code
	const callbackUrl = `${redirect_uri}?code=${rawToken}&state=${encodeURIComponent(state)}`;

	return c.redirect(callbackUrl, 302);
});

// Token exchange endpoint
const tokenRoute = createRoute({
	method: "post",
	path: "/token",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						code: z.string().min(1),
						client_secret: z.string().min(1),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						session_token: z.string(),
						user: z.object({
							id: z.string(),
							email: z.string(),
							name: z.string().nullable(),
						}),
						expires_in: z.number(),
					}),
				},
			},
			description: "Session token",
		},
	},
});

crossDomainAuth.openapi(tokenRoute, async (c) => {
	const { code, client_secret } = c.req.valid("json");

	// Validate client secret
	if (client_secret !== crossDomainClientSecret) {
		logger.warn("Cross-domain auth: invalid client_secret");
		throw new HTTPException(401, {
			message: "Invalid client_secret",
		});
	}

	// Hash the code and look up token
	const hashedToken = hashToken(code);

	const tokenRecord = await db.query.crossDomainAuthToken.findFirst({
		where: {
			token: hashedToken,
		},
	});

	if (!tokenRecord) {
		logger.warn("Cross-domain auth: token not found");
		throw new HTTPException(400, {
			message: "Invalid or expired code",
		});
	}

	// Check if token is expired
	if (tokenRecord.expiresAt < new Date()) {
		logger.warn("Cross-domain auth: token expired", {
			tokenId: tokenRecord.id,
		});
		throw new HTTPException(400, {
			message: "Code has expired",
		});
	}

	// Check if token has already been used
	if (tokenRecord.usedAt) {
		logger.warn("Cross-domain auth: token already used", {
			tokenId: tokenRecord.id,
		});
		throw new HTTPException(400, {
			message: "Code has already been used",
		});
	}

	// Mark token as used
	await db
		.update(tables.crossDomainAuthToken)
		.set({ usedAt: new Date() })
		.where(eq(tables.crossDomainAuthToken.id, tokenRecord.id));

	// Get user's active session
	const session = await db.query.session.findFirst({
		where: {
			userId: tokenRecord.userId,
			expiresAt: { gt: new Date() },
		},
		orderBy: (sessions, { desc }) => [desc(sessions.createdAt)],
	});

	if (!session) {
		logger.warn("Cross-domain auth: no active session found", {
			userId: tokenRecord.userId,
		});
		throw new HTTPException(400, {
			message: "No active session found",
		});
	}

	// Get user info
	const user = await db.query.user.findFirst({
		where: {
			id: tokenRecord.userId,
		},
	});

	if (!user) {
		throw new HTTPException(400, {
			message: "User not found",
		});
	}

	// Calculate expires_in in seconds
	const expiresIn = Math.floor(
		(session.expiresAt.getTime() - Date.now()) / 1000,
	);

	logger.info("Cross-domain auth: token exchanged successfully", {
		userId: user.id,
	});

	return c.json({
		session_token: session.token,
		user: {
			id: user.id,
			email: user.email,
			name: user.name,
		},
		expires_in: expiresIn,
	});
});
