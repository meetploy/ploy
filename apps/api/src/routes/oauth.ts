import crypto from "crypto";

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import { apiAuth as auth } from "@/auth/config.js";
import { assertSessionActive } from "@/auth/session-check.js";

import { db, tables, sql } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { getClientIp } from "@meetploy/shared";

import { nativeOauth } from "./oauth-native.js";

import type { ServerTypes } from "@/vars.js";

/** Compares digests so the time taken reveals nothing about the secret. */
function clientSecretMatches(
	provided: string | undefined,
	expected: string | null,
): boolean {
	if (!provided || !expected) {
		return false;
	}
	const digest = (value: string) =>
		crypto.createHash("sha256").update(value).digest();
	return crypto.timingSafeEqual(digest(provided), digest(expected));
}

interface OAuthClient {
	clientId: string;
	clientSecret: string;
	redirectUri: string;
	isPublic: boolean;
}

function parseOAuthClients(): OAuthClient[] {
	const clientIds =
		process.env.OAUTH_CLIENT_ID?.split(",").map((s) => s.trim()) || [];
	const clientSecrets =
		process.env.OAUTH_CLIENT_SECRET?.split(",").map((s) => s.trim()) || [];
	const redirectUris =
		process.env.OAUTH_REDIRECT_URI?.split(",").map((s) => s.trim()) || [];

	return clientIds.map((clientId, index) => ({
		clientId,
		clientSecret: clientSecrets[index] || "",
		redirectUri: redirectUris[index] || "",
		isPublic: clientId === "ploy-cli",
	}));
}

const OAUTH_CLIENTS = parseOAuthClients();
const UI_URL = process.env.UI_URL || "http://localhost:3002";
const API_URL = process.env.API_URL || "http://localhost:4002";

const AUTH_CODE_EXPIRY_MS = 10 * 60 * 1000;

export const oauth = new OpenAPIHono<ServerTypes>();

const authorizeQuerySchema = z.object({
	response_type: z.literal("code"),
	client_id: z.string(),
	redirect_uri: z.string().url(),
	state: z.string().optional(),
	scope: z.string().optional(),
});

const authorize = createRoute({
	method: "get",
	path: "/authorize",
	request: {
		query: authorizeQuerySchema,
	},
	responses: {
		302: {
			description: "Redirect to client or login",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
						error_description: z.string(),
					}),
				},
			},
			description: "Invalid request",
		},
	},
});

oauth.openapi(authorize, async (c) => {
	const { client_id, redirect_uri, state, scope } = c.req.valid("query");

	if (OAUTH_CLIENTS.length === 0) {
		return c.json(
			{
				error: "server_error",
				error_description: "OAuth provider not configured",
			},
			400,
		);
	}

	const client = OAUTH_CLIENTS.find((cl) => cl.clientId === client_id);
	if (!client) {
		return c.json(
			{
				error: "invalid_client",
				error_description: "Unknown client_id",
			},
			400,
		);
	}

	if (client.redirectUri !== redirect_uri) {
		return c.json(
			{
				error: "invalid_request",
				error_description: "Invalid redirect_uri",
			},
			400,
		);
	}

	const session = await auth.api.getSession({ headers: c.req.raw.headers });

	if (!session?.user) {
		const returnUrl = new URL("/oauth/authorize", API_URL);
		returnUrl.searchParams.set("response_type", "code");
		returnUrl.searchParams.set("client_id", client_id);
		returnUrl.searchParams.set("redirect_uri", redirect_uri);
		if (state) {
			returnUrl.searchParams.set("state", state);
		}
		if (scope) {
			returnUrl.searchParams.set("scope", scope);
		}

		const loginUrl = new URL("/login", UI_URL);
		loginUrl.searchParams.set("callbackUrl", returnUrl.toString());

		return c.redirect(loginUrl.toString(), 302);
	}

	const code = crypto.randomBytes(32).toString("hex");
	const expiresAt = new Date(Date.now() + AUTH_CODE_EXPIRY_MS);

	await db.insert(tables.oauthAuthorizationCode).values({
		code,
		userId: session.user.id,
		clientId: client_id,
		redirectUri: redirect_uri,
		expiresAt,
		state: state || null,
	});

	await assertSessionActive(session.session.id);

	logger.info("OAuth authorization code generated", {
		userId: session.user.id,
		clientId: client_id,
	});

	const redirectUrl = new URL(redirect_uri);
	redirectUrl.searchParams.set("code", code);
	if (state) {
		redirectUrl.searchParams.set("state", state);
	}

	return c.redirect(redirectUrl.toString(), 302);
});

const tokenRequestSchema = z.object({
	grant_type: z.literal("authorization_code"),
	code: z.string(),
	redirect_uri: z.string().url(),
	client_id: z.string(),
	client_secret: z.string().optional(),
});

const tokenResponseSchema = z.object({
	access_token: z.string(),
	token_type: z.literal("Bearer"),
	expires_in: z.number(),
	scope: z.string().optional(),
});

const tokenErrorSchema = z.object({
	error: z.string(),
	error_description: z.string(),
});

const token = createRoute({
	method: "post",
	path: "/token",
	request: {
		body: {
			content: {
				"application/x-www-form-urlencoded": {
					schema: tokenRequestSchema,
				},
				"application/json": {
					schema: tokenRequestSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: tokenResponseSchema,
				},
			},
			description: "Access token response",
		},
		400: {
			content: {
				"application/json": {
					schema: tokenErrorSchema,
				},
			},
			description: "Invalid request",
		},
	},
});

oauth.openapi(token, async (c) => {
	let body: z.infer<typeof tokenRequestSchema>;
	const contentType = c.req.header("content-type");

	if (contentType?.includes("application/x-www-form-urlencoded")) {
		const formData = await c.req.parseBody();
		const parseResult = tokenRequestSchema.safeParse(formData);
		if (!parseResult.success) {
			return c.json(
				{
					error: "invalid_request",
					error_description: "Invalid request body",
				},
				400 as const,
			);
		}
		body = parseResult.data;
	} else {
		let json: unknown;
		try {
			json = await c.req.json();
		} catch {
			return c.json(
				{
					error: "invalid_request",
					error_description: "Request body must be valid JSON",
				},
				400 as const,
			);
		}
		const parseResult = tokenRequestSchema.safeParse(json);
		if (!parseResult.success) {
			return c.json(
				{
					error: "invalid_request",
					error_description: "Invalid request body",
				},
				400 as const,
			);
		}
		body = parseResult.data;
	}

	const { code, redirect_uri, client_id, client_secret } = body;

	const client = OAUTH_CLIENTS.find((cl) => cl.clientId === client_id);
	if (!client) {
		return c.json(
			{
				error: "invalid_client",
				error_description: "Invalid client credentials",
			},
			400 as const,
		);
	}

	// Only validate client_secret for non-public clients
	if (
		!client.isPublic &&
		!clientSecretMatches(client_secret, client.clientSecret)
	) {
		return c.json(
			{
				error: "invalid_client",
				error_description: "Invalid client credentials",
			},
			400 as const,
		);
	}

	const authCode = await db.query.oauthAuthorizationCode.findFirst({
		where: {
			code,
			clientId: client_id,
			used: false,
		},
	});

	if (!authCode) {
		return c.json(
			{
				error: "invalid_grant",
				error_description: "Invalid authorization code",
			},
			400 as const,
		);
	}

	if (authCode.expiresAt < new Date()) {
		return c.json(
			{
				error: "invalid_grant",
				error_description: "Authorization code has expired",
			},
			400 as const,
		);
	}

	if (authCode.redirectUri !== redirect_uri) {
		return c.json(
			{
				error: "invalid_grant",
				error_description: "redirect_uri mismatch",
			},
			400 as const,
		);
	}

	const sessionToken = crypto.randomBytes(32).toString("base64url");
	const sessionExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

	const consumed = await consumeLegacyCode(
		authCode.id,
		client_id,
		redirect_uri,
		{
			token: sessionToken,
			userId: authCode.userId,
			expiresAt: sessionExpiresAt,
			ipAddress: getClientIp(c.req.raw.headers, process.env),
			userAgent: c.req.header("user-agent") || null,
		},
	);
	if (!consumed) {
		return c.json(
			{
				error: "invalid_grant",
				error_description: "Invalid authorization code",
			},
			400 as const,
		);
	}

	logger.info("OAuth access token issued", {
		userId: authCode.userId,
		clientId: client_id,
	});

	return c.json(
		{
			access_token: sessionToken,
			token_type: "Bearer" as const,
			expires_in: 30 * 24 * 60 * 60,
		},
		200 as const,
	);
});

const userinfoResponseSchema = z.object({
	sub: z.string(),
	email: z.string(),
	email_verified: z.boolean(),
	name: z.string().nullable(),
	picture: z.string().nullable(),
});

const userinfo = createRoute({
	method: "get",
	path: "/userinfo",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: userinfoResponseSchema,
				},
			},
			description: "User info response",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ error: z.string() }),
				},
			},
			description: "Unauthorized",
		},
	},
});

oauth.openapi(userinfo, async (c) => {
	const authHeader = c.req.header("authorization");

	if (!authHeader?.startsWith("Bearer ")) {
		return c.json({ error: "invalid_token" }, 401 as const);
	}

	const accessToken = authHeader.slice(7);

	const session = await db.query.session.findFirst({
		where: {
			token: accessToken,
		},
	});

	if (!session || session.expiresAt < new Date()) {
		return c.json({ error: "invalid_token" }, 401 as const);
	}

	const user = await db.query.user.findFirst({
		where: {
			id: session.userId,
		},
	});

	if (!user) {
		return c.json({ error: "invalid_token" }, 401 as const);
	}

	return c.json(
		{
			sub: user.id,
			email: user.email,
			email_verified: user.emailVerified,
			name: user.name,
			picture: user.image,
		},
		200 as const,
	);
});

oauth.route("/native", nativeOauth);
async function consumeLegacyCode(
	codeId: string,
	clientId: string,
	redirectUri: string,
	session: typeof tables.session.$inferInsert,
): Promise<boolean> {
	return await db.transaction(async (tx) => {
		const [consumed] = await tx
			.update(tables.oauthAuthorizationCode)
			.set({ used: true })
			.where(
				sql`
			${tables.oauthAuthorizationCode.id} = ${codeId}
			AND ${tables.oauthAuthorizationCode.clientId} = ${clientId}
			AND ${tables.oauthAuthorizationCode.redirectUri} = ${redirectUri}
			AND ${tables.oauthAuthorizationCode.used} = false
			AND ${tables.oauthAuthorizationCode.expiresAt} > ${new Date().toISOString()}
		`,
			)
			.returning({
				id: tables.oauthAuthorizationCode.id,
				expiresAt: tables.oauthAuthorizationCode.expiresAt,
			});
		if (!consumed || consumed.expiresAt.getTime() <= Date.now()) {
			return false;
		}
		await tx.insert(tables.session).values(session);
		return true;
	});
}
