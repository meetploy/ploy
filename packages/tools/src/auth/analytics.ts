import { createHmac, randomBytes } from "node:crypto";

import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { boundedAnalyticsBody } from "@/product-analytics-body.js";
import {
	incomingBatchSchema,
	MAX_BATCH_BYTES,
} from "@/product-analytics-validation.js";

import {
	hashToken,
	SESSION_COOKIE,
	verifySessionToken,
	isCookieDomainTrusted,
	sharedSessionCookie,
} from "./tokens.js";

import type { AuthRuntime } from "./types.js";
import type { Context } from "hono";

export interface AuthAnalyticsStateStore {
	get: (key: string) => Promise<string | null>;
	set: (key: string, value: string, ttlSeconds: number) => Promise<void>;
	delete: (key: string) => Promise<void>;
	/** Atomically delete a grant and return it only while the consent generation still matches. */
	consume: (
		key: string,
		consentKey: string,
		expectedConsent: string,
	) => Promise<string | null>;
}
export interface AuthAnalyticsRuntime {
	secret: string;
	generation?: string;
	store: AuthAnalyticsStateStore;
	ingest: (
		body: unknown,
		actorId: string,
	) => Promise<{ accepted: number; duplicates: number }>;
}
const opaqueToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const consentInput = z
	.object({ consent: z.literal(true), anonymousId: z.string().min(1).max(128) })
	.strict();
const grantInput = z.object({ consentToken: opaqueToken }).strict();
const eventsInput = z
	.object({ grant: opaqueToken, batch: incomingBatchSchema })
	.strict();
const revokeInput = z.object({ consent: z.literal(false) }).strict();
const consentState = z
	.object({
		audience: z.literal("ploy-auth-analytics-consent:v1"),
		tokenHash: z.string(),
		anonymousHash: z.string(),
		expiresAt: z.number(),
	})
	.strict();
const grantState = z
	.object({
		audience: z.literal("ploy-auth-analytics-events:v1"),
		projectId: z.string(),
		sessionHash: z.string(),
		consentHash: z.string(),
		anonymousHash: z.string(),
		expiresAt: z.number(),
	})
	.strict();
function digest(rt: AuthRuntime, purpose: string, value: string): string {
	return createHmac("sha256", rt.analytics!.secret)
		.update(
			JSON.stringify([
				"ploy-auth-analytics:v1",
				purpose,
				rt.scope,
				purpose === "actor" ? "" : (rt.analytics!.generation ?? ""),
				value,
			]),
		)
		.digest("hex");
}
async function stateOperation<T>(operation: Promise<T>): Promise<T> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			operation,
			new Promise<never>((_, reject) => {
				timeout = setTimeout(() => reject(new Error("timeout")), 1000);
				timeout.unref();
			}),
		]);
	} catch {
		throw new HTTPException(503, {
			message: "Analytics identity state unavailable",
		});
	} finally {
		if (timeout) {
			clearTimeout(timeout);
		}
	}
}
function decodeState<T>(raw: string | null, schema: z.ZodType<T>): T {
	let body: unknown;
	try {
		body = JSON.parse(raw ?? "null");
	} catch {
		throw new HTTPException(403, {
			message: "Invalid analytics identity grant",
		});
	}
	const parsed = schema.safeParse(body);
	if (!parsed.success) {
		throw new HTTPException(403, {
			message: "Invalid analytics identity grant",
		});
	}
	return parsed.data;
}
async function verifiedSession(
	rt: AuthRuntime,
	token: string,
	requireVerified: boolean = true,
) {
	const payload = verifySessionToken(token, rt.secret);
	const now = Date.now();
	if (
		!payload ||
		!isCookieDomainTrusted(
			payload,
			rt.validatedCookieDomain ?? rt.cookieDomain,
		) ||
		payload.exp * 1000 <= now
	) {
		throw new HTTPException(403, {
			message: "A live Ploy Auth session is required",
		});
	}
	const tokenHash = hashToken(token);
	const [session] = await rt.store.query<{
		id: string;
		user_id: string;
		revoked: number;
		expires_at: string;
	}>(
		`SELECT id, user_id, revoked, expires_at FROM ${rt.tables.sessions} WHERE token_hash = ?`,
		[tokenHash],
	);
	if (
		!session ||
		session.id !== payload.jti ||
		session.user_id !== payload.sub ||
		session.revoked !== 0 ||
		!(Date.parse(session.expires_at) > now)
	) {
		throw new HTTPException(403, {
			message: "A live Ploy Auth session is required",
		});
	}
	const [user] = await rt.store.query<{ id: string; email_verified: number }>(
		`SELECT id, email_verified FROM ${rt.tables.users} WHERE id = ?`,
		[payload.sub],
	);
	if (!user || (requireVerified && user.email_verified !== 1)) {
		throw new HTTPException(403, {
			message: "A verified Ploy Auth account is required",
		});
	}
	if (
		Math.min(payload.exp * 1000, Date.parse(session.expires_at)) <= Date.now()
	) {
		throw new HTTPException(403, {
			message: "Ploy Auth session expired during verification",
		});
	}
	return {
		userId: user.id,
		sessionHash: digest(rt, "session", tokenHash),
		expiresAt: Math.min(payload.exp * 1000, Date.parse(session.expires_at)),
	};
}
export function createAuthAnalyticsRoutes() {
	const app = new Hono<{ Variables: { authRuntime: AuthRuntime } }>();
	app.use("*", async (c, next) => {
		const rt = c.get("authRuntime");
		c.header("Cache-Control", "no-store");
		if (!rt.analytics) {
			throw new HTTPException(404, {
				message: "Verified analytics identity is disabled",
			});
		}
		// This marker is stamped only by the handler; customer scoped bindings reject this entire subtree.
		if (
			c.req.header("X-Ploy-Auth-Transport") !== "browser" ||
			!rt.appOrigin ||
			c.req.header("Origin") !== rt.appOrigin ||
			!sessionCookie(c, rt)
		) {
			throw new HTTPException(403, {
				message: "First-party authenticated consent is required",
			});
		}
		if (
			!/^application\/json(?:;|$)/i.test(c.req.header("Content-Type") ?? "")
		) {
			throw new HTTPException(415, {
				message: "JSON analytics identity requests are required",
			});
		}
		const admission = await rt.rateLimiter.hit(
			`${rt.scope}:analytics-identity:${hashToken(sessionCookie(c, rt)!)}`,
			120,
			60,
		);
		if (!admission.allowed) {
			throw new HTTPException(429, {
				message: "Analytics identity rate limit exceeded",
			});
		}
		await next();
	});
	app.use("*", boundedAnalyticsBody(MAX_BATCH_BYTES));
	const handle =
		(action: "consent" | "grant" | "events" | "revoke") =>
		async (c: Context<{ Variables: { authRuntime: AuthRuntime } }>) => {
			const rt = c.get("authRuntime");
			const analytics = rt.analytics!;
			let body: unknown;
			try {
				body = await c.req.json();
			} catch {
				throw new HTTPException(400, {
					message: "Invalid analytics identity JSON",
				});
			}
			if (
				(action === "grant" && !grantInput.safeParse(body).success) ||
				(action === "events" && !eventsInput.safeParse(body).success)
			) {
				throw new HTTPException(400, {
					message: "Invalid analytics identity request",
				});
			}
			const session = await verifiedSession(
				rt,
				sessionCookie(c, rt)!,
				action !== "revoke",
			);
			const consentKey = `product-analytics:identity:consent:${rt.scope}:${session.sessionHash}`;
			const now = Date.now();
			if (action === "revoke") {
				if (!revokeInput.safeParse(body).success) {
					throw new HTTPException(400, {
						message: "Explicit consent revocation is required",
					});
				}
				await stateOperation(analytics.store.delete(consentKey));
				return c.json({ revoked: true });
			}
			if (action === "consent") {
				const parsed = consentInput.safeParse(body);
				if (!parsed.success) {
					throw new HTTPException(400, {
						message:
							"Explicit identity consent without identity claims is required",
					});
				}
				const consentToken = randomBytes(32).toString("base64url");
				const expiresAt = Math.min(now + 15 * 60000, session.expiresAt);
				const value = JSON.stringify({
					audience: "ploy-auth-analytics-consent:v1",
					tokenHash: hashToken(consentToken),
					anonymousHash: digest(rt, "anonymous", parsed.data.anonymousId),
					expiresAt,
				});
				await stateOperation(
					analytics.store.set(
						consentKey,
						value,
						Math.max(1, Math.ceil((expiresAt - now) / 1000)),
					),
				);
				return c.json({
					consentToken,
					expiresAt: new Date(expiresAt).toISOString(),
				});
			}
			const rawConsent = await stateOperation(analytics.store.get(consentKey));
			const consent = decodeState(rawConsent, consentState);
			if (consent.expiresAt <= now) {
				throw new HTTPException(403, {
					message: "Analytics identity consent expired",
				});
			}
			if (action === "grant") {
				const parsed = grantInput.safeParse(body);
				if (!parsed.success) {
					throw new HTTPException(400, {
						message: "Invalid analytics consent token",
					});
				}
				if (hashToken(parsed.data.consentToken) !== consent.tokenHash) {
					throw new HTTPException(403, {
						message: "Analytics consent was revoked or replaced",
					});
				}
				const grant = randomBytes(32).toString("base64url");
				const expiresAt = Math.min(
					now + 60000,
					consent.expiresAt,
					session.expiresAt,
				);
				const value = JSON.stringify({
					audience: "ploy-auth-analytics-events:v1",
					projectId: rt.scope,
					sessionHash: session.sessionHash,
					consentHash: hashToken(rawConsent!),
					anonymousHash: consent.anonymousHash,
					expiresAt,
				});
				await stateOperation(
					analytics.store.set(
						`product-analytics:identity:grant:${rt.scope}:${hashToken(grant)}`,
						value,
						Math.max(1, Math.ceil((expiresAt - now) / 1000)),
					),
				);
				return c.json({ grant, expiresAt: new Date(expiresAt).toISOString() });
			}
			const parsed = eventsInput.safeParse(body);
			if (!parsed.success) {
				throw new HTTPException(400, {
					message: "Invalid verified analytics batch or identity claims",
				});
			}
			const value = await stateOperation(
				analytics.store.consume(
					`product-analytics:identity:grant:${rt.scope}:${hashToken(parsed.data.grant)}`,
					consentKey,
					rawConsent!,
				),
			);
			const grant = decodeState(value, grantState);
			const admissionTime = Date.now();
			if (
				grant.projectId !== rt.scope ||
				grant.sessionHash !== session.sessionHash ||
				grant.consentHash !== hashToken(rawConsent!) ||
				grant.expiresAt <= admissionTime ||
				consent.expiresAt <= admissionTime ||
				session.expiresAt <= admissionTime ||
				grant.anonymousHash !== consent.anonymousHash ||
				parsed.data.batch.events.some(
					(event) =>
						digest(rt, "anonymous", event.anonymousId) !== grant.anonymousHash,
				)
			) {
				throw new HTTPException(403, {
					message: "Analytics grant scope or consent mismatch",
				});
			}
			// No alias: only this batch is attributed. Past anonymous events are never rewritten.
			return c.json(
				await analytics.ingest(
					parsed.data.batch,
					`pauth_${digest(rt, "actor", session.userId)}`,
				),
			);
		};
	for (const action of ["consent", "grant", "events", "revoke"] as const) {
		app.post(`/${action}`, handle(action));
	}
	return app;
}
function sessionCookie(c: Context, rt: AuthRuntime): string | undefined {
	return (
		sharedSessionCookie(
			c.req.header("Cookie"),
			rt.secret,
			rt.validatedCookieDomain ?? rt.cookieDomain,
		) ?? getCookie(c, SESSION_COOKIE)
	);
}
