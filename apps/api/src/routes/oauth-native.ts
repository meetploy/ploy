import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";

import { apiAuth } from "@/auth/config.js";
import { assertSessionActive } from "@/auth/session-check.js";
import {
	createNativeConsent,
	consumeNativeConsent,
	nativeConsentHtml,
} from "@/services/native-oauth-consent.js";
import {
	isNativeRedirectAllowed,
	parseNativeScope,
} from "@/services/native-oauth-policy.js";
import {
	nativeClientUserAllowed,
	resolveNativeClient,
} from "@/services/native-oauth-registry.js";
import {
	exchangeNativeCode,
	issueNativeCode,
	nativeUserinfo,
	refreshNativeToken,
	revokeNativeToken,
} from "@/services/native-oauth.js";

import type { ServerTypes } from "@/vars.js";

const errorSchema = z.object({
	error: z.string(),
	error_description: z.string().optional(),
});
const errorResponse = {
	description: "OAuth error",
	content: { "application/json": { schema: errorSchema } },
};
const authorizeQuery = z
	.object({
		response_type: z.literal("code"),
		client_id: z.string().min(1).max(128),
		redirect_uri: z.string().url().max(2048),
		state: z.string().min(16).max(512),
		code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
		code_challenge_method: z.literal("S256"),
		scope: z.string().min(1).max(256),
	})
	.strict();
const tokenForm = z.discriminatedUnion("grant_type", [
	z
		.object({
			grant_type: z.literal("authorization_code"),
			client_id: z.string().min(1).max(128),
			code: z.string().min(1).max(256),
			redirect_uri: z.string().url().max(2048),
			code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
		})
		.strict(),
	z
		.object({
			grant_type: z.literal("refresh_token"),
			client_id: z.string().min(1).max(128),
			refresh_token: z.string().min(1).max(256),
		})
		.strict(),
]);
const tokenResponse = z.object({
	access_token: z.string(),
	token_type: z.literal("Bearer"),
	expires_in: z.number(),
	refresh_token: z.string(),
	scope: z.string(),
});
const revokeForm = z
	.object({
		client_id: z.string().min(1).max(128),
		token: z.string().min(1).max(256),
		token_type_hint: z.enum(["access_token", "refresh_token"]).optional(),
	})
	.strict();
const userinfoResponse = z.object({
	sub: z.string(),
	aud: z.string(),
	client_id: z.string(),
	scope: z.string(),
	name: z.string().nullable().optional(),
	picture: z.string().nullable().optional(),
	email: z.string().optional(),
	email_verified: z.boolean().optional(),
});

export const nativeOauth = new OpenAPIHono<ServerTypes>({
	defaultHook: (result, c) => {
		if (!result.success) {
			return c.json({ error: "invalid_request" }, 400);
		}
		return undefined;
	},
});

nativeOauth.use("*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	c.header("Pragma", "no-cache");
	c.header("Referrer-Policy", "no-referrer");
	const query = new URL(c.req.url).searchParams;
	if ([...query.keys()].some((key) => query.getAll(key).length !== 1)) {
		return c.json({ error: "invalid_request" }, 400);
	}
	await next();
	return undefined;
});
nativeOauth.use(
	"*",
	bodyLimit({
		maxSize: 8192,
		onError: (c) => c.json({ error: "invalid_request" }, 413),
	}),
);

nativeOauth.openapi(
	createRoute({
		method: "get",
		path: "/authorize",
		request: { query: authorizeQuery },
		responses: {
			200: {
				description:
					"Explicit browser identity consent for registered applications",
				content: { "text/html": { schema: z.string() } },
			},
			302: { description: "Redirect to registered callback or browser login" },
			400: errorResponse,
			403: errorResponse,
		},
	}),
	async (c) => {
		const query = c.req.valid("query");
		const client = await resolveNativeClient(query.client_id);
		if (!client) {
			return c.json({ error: "invalid_client" }, 400);
		}
		if (!isNativeRedirectAllowed(client, query.redirect_uri)) {
			return c.json(
				{ error: "invalid_request", error_description: "Invalid redirect_uri" },
				400,
			);
		}
		const scope = parseNativeScope(client, query.scope);
		if (!scope) {
			return c.json({ error: "invalid_scope" }, 400);
		}
		const session = await apiAuth.api.getSession({
			headers: c.req.raw.headers,
		});
		if (!session?.user) {
			const returnUrl = new URL(
				"/oauth/native/authorize",
				process.env.API_URL || "http://localhost:4002",
			);
			for (const [key, value] of Object.entries(query)) {
				returnUrl.searchParams.set(key, value);
			}
			const login = new URL(
				"/login",
				process.env.UI_URL || "http://localhost:3002",
			);
			login.searchParams.set("callbackUrl", returnUrl.toString());
			return c.redirect(login.toString(), 302);
		}
		if (!(await nativeClientUserAllowed(client, session.user.id))) {
			return c.json({ error: "access_denied" }, 403);
		}
		if (client.organizationId) {
			const callbackOrigin = new URL(query.redirect_uri).origin;
			// URL hostnames can contain CSP delimiters or wildcards; require a literal source.
			if (
				!/^https?:\/\/(?:[a-z\d-]+(?:\.[a-z\d-]+)*\.?|\[[a-f\d:]+\])(?::\d+)?$/i.test(
					callbackOrigin,
				)
			) {
				return c.json({ error: "invalid_request" }, 400);
			}
			const ticket = await createNativeConsent({
				userId: session.user.id,
				clientId: client.clientId,
				redirectUri: query.redirect_uri,
				codeChallenge: query.code_challenge,
				scope,
				state: query.state,
			});
			if (!ticket) {
				return c.json({ error: "invalid_request" }, 400);
			}
			c.header(
				"Content-Security-Policy",
				`default-src 'none'; form-action 'self' ${callbackOrigin}; frame-ancestors 'none'; base-uri 'none'`,
			);
			c.header("X-Frame-Options", "DENY");
			// Preserve form Origin while withholding authorization URLs from other origins.
			c.header("Referrer-Policy", "same-origin");
			return c.html(
				nativeConsentHtml({
					ticket,
					name: client.name || client.clientId,
					organization: `${client.organizationName} (${client.organizationId})`,
					clientId: client.clientId,
					scope,
					redirectUri: query.redirect_uri,
				}),
				200,
			);
		}
		const code = await issueNativeCode({
			userId: session.user.id,
			clientId: client.clientId,
			redirectUri: query.redirect_uri,
			codeChallenge: query.code_challenge,
			scope,
		});
		await assertSessionActive(session.session.id);
		const callback = new URL(query.redirect_uri);
		callback.searchParams.set("code", code);
		callback.searchParams.set("state", query.state);
		return c.redirect(callback.toString(), 302);
	},
);

nativeOauth.openapi(
	createRoute({
		method: "post",
		path: "/token",
		request: {
			body: {
				required: true,
				content: { "application/x-www-form-urlencoded": { schema: tokenForm } },
			},
		},
		responses: {
			200: {
				description: "App-scoped opaque bearer and rotating refresh tokens",
				content: { "application/json": { schema: tokenResponse } },
			},
			400: errorResponse,
		},
	}),
	async (c) => {
		const form = c.req.valid("form");
		if (!(await resolveNativeClient(form.client_id))) {
			return c.json({ error: "invalid_client" }, 400);
		}
		const result =
			form.grant_type === "authorization_code"
				? await exchangeNativeCode({
						clientId: form.client_id,
						code: form.code,
						redirectUri: form.redirect_uri,
						codeVerifier: form.code_verifier,
					})
				: await refreshNativeToken(form.client_id, form.refresh_token);
		if (!result) {
			return c.json({ error: "invalid_grant" }, 400);
		}
		return c.json(result, 200);
	},
);

nativeOauth.openapi(
	createRoute({
		method: "post",
		path: "/revoke",
		request: {
			body: {
				required: true,
				content: {
					"application/x-www-form-urlencoded": { schema: revokeForm },
				},
			},
		},
		responses: {
			200: { description: "Grant revoked (also returned for unknown tokens)" },
			400: errorResponse,
		},
	}),
	async (c) => {
		const form = c.req.valid("form");
		if (!(await resolveNativeClient(form.client_id))) {
			return c.json({ error: "invalid_client" }, 400);
		}
		await revokeNativeToken(form.client_id, form.token);
		return c.body(null, 200);
	},
);

nativeOauth.openapi(
	createRoute({
		method: "get",
		path: "/userinfo",
		responses: {
			200: {
				description: "Native identity, not a platform session",
				content: { "application/json": { schema: userinfoResponse } },
			},
			401: errorResponse,
		},
	}),
	async (c) => {
		const match = /^Bearer (ploy_na_[A-Za-z0-9_-]{43})$/i.exec(
			c.req.header("authorization") || "",
		);
		const user = match ? await nativeUserinfo(match[1]) : null;
		if (!user) {
			c.header("WWW-Authenticate", 'Bearer error="invalid_token"');
			return c.json({ error: "invalid_token" }, 401);
		}
		return c.json(user, 200);
	},
);

const consentForm = z
	.object({
		consent: z.string().min(32).max(128),
		action: z.enum(["approve", "deny"]),
	})
	.strict();
nativeOauth.openapi(
	createRoute({
		method: "post",
		path: "/authorize",
		request: {
			body: {
				required: true,
				content: {
					"application/x-www-form-urlencoded": { schema: consentForm },
				},
			},
		},
		responses: {
			302: { description: "User approved or denied identity consent" },
			400: errorResponse,
			401: errorResponse,
			403: errorResponse,
		},
	}),
	async (c) => {
		const trustedOrigin = new URL(
			process.env.API_URL || "http://localhost:4002",
		).origin;
		if (
			c.req.header("origin") !== trustedOrigin ||
			c.req.header("sec-fetch-site") === "cross-site"
		) {
			return c.json({ error: "invalid_request" }, 403);
		}
		const headers = new Headers(c.req.raw.headers);
		headers.delete("authorization");
		const session = await apiAuth.api.getSession({ headers });
		if (!session?.user) {
			return c.json({ error: "login_required" }, 401);
		}
		const form = c.req.valid("form");
		const result = await consumeNativeConsent(
			session.user.id,
			form.consent,
			form.action === "approve",
		);
		if (!result) {
			return c.json(
				{
					error: "invalid_request",
					error_description: "Consent expired or changed; restart sign-in",
				},
				400,
			);
		}
		await assertSessionActive(session.session.id);
		const callback = new URL(result.redirectUri);
		callback.searchParams.set("state", result.state);
		if (result.code) {
			callback.searchParams.set("code", result.code);
		} else {
			callback.searchParams.set("error", "access_denied");
		}
		return c.redirect(callback.toString(), 302);
	},
);
