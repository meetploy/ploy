import { deleteCookie, getCookie, setCookie } from "hono/cookie";

import { authSessionUpdateAge } from "@meetploy/shared";

import {
	MAX_SESSION_COOKIE_CACHE_AGE,
	MAX_SESSION_LIFETIME,
	SESSION_CACHE_COOKIE,
	SESSION_COOKIE,
	SESSION_FRESH_COOKIE,
	signSessionCache,
	verifySessionCache,
	verifySessionToken,
	type SessionPayload,
} from "./tokens.js";

import type { AuthRuntime, AuthSettings, PublicUser } from "./types.js";
import type { Context } from "hono";

export interface StoredSession {
	id: string;
	user_id: string;
	revoked: number;
	expires_at: string;
	created_at: string;
}

export interface SessionRefreshPlan {
	/** When the session expires, extended or not. */
	expiresAt: number;
	refreshed: boolean;
	/** When the session is next due for a refresh, or its expiry if never. */
	nextRefreshAt: number;
}

/** Keep legacy short-lived sessions refreshable when their old default interval reaches or exceeds their lifetime. */
export function sessionUpdateAge(settings: AuthSettings): number {
	return authSessionUpdateAge(settings);
}

/** Seconds a new session may live in total, counting every extension. */
export function sessionLifetime(settings: AuthSettings): number {
	if (sessionUpdateAge(settings) === 0) {
		return settings.sessionExpiry;
	}
	return Math.max(
		settings.sessionExpiry,
		Math.min(
			settings.sessionMaxLifetime ?? MAX_SESSION_LIFETIME,
			MAX_SESSION_LIFETIME,
		),
	);
}

function sessionCookieCacheMaxAge(settings: AuthSettings): number {
	return Math.min(
		Math.max(0, settings.sessionCookieCacheMaxAge ?? 0),
		MAX_SESSION_COOKIE_CACHE_AGE,
	);
}

/** Sliding expiry: after a positive refresh interval, move expiry to the idle lifetime from now, never past the signing token's limit. Ploy intentionally uses 0 to disable renewal. Times are epoch milliseconds. */
export function planSessionRefresh(
	settings: AuthSettings,
	session: { expiresAt: number; createdAt: number; tokenExpiresAt: number },
	now: number = Date.now(),
): SessionRefreshPlan {
	const expiresInMs = settings.sessionExpiry * 1000;
	const updateAgeMs = sessionUpdateAge(settings) * 1000;
	const limit = Math.min(
		session.tokenExpiresAt,
		session.createdAt + sessionLifetime(settings) * 1000,
	);
	const extendable = updateAgeMs > 0 && session.expiresAt < limit;
	const refreshAt = session.expiresAt - expiresInMs + updateAgeMs;
	if (extendable && refreshAt <= now) {
		const expiresAt = Math.min(now + expiresInMs, limit);
		if (expiresAt > session.expiresAt) {
			return {
				expiresAt,
				refreshed: true,
				nextRefreshAt:
					expiresAt < limit
						? Math.min(now + updateAgeMs, expiresAt)
						: expiresAt,
			};
		}
	}
	return {
		expiresAt: session.expiresAt,
		refreshed: false,
		nextRefreshAt: extendable
			? Math.min(Math.max(refreshAt, now), session.expiresAt)
			: session.expiresAt,
	};
}

function secondsUntil(at: number, now: number): number {
	return Math.max(1, Math.ceil((at - now) / 1000));
}

function sessionCookieOptions(rt: AuthRuntime, maxAge: number) {
	return {
		httpOnly: true,
		secure: rt.secureCookies,
		sameSite: "Lax" as const,
		path: "/",
		maxAge,
	};
}

function fromCookie(c: Context, token: string): boolean {
	return getCookie(c, SESSION_COOKIE) === token;
}

/** Mark a session fresh until its next refresh is due. */
export function markSessionFresh(
	c: Context,
	rt: AuthRuntime,
	nextRefreshAt: number,
	now: number = Date.now(),
): void {
	setCookie(
		c,
		SESSION_FRESH_COOKIE,
		"1",
		sessionCookieOptions(rt, secondsUntil(nextRefreshAt, now)),
	);
}

/** The fresh marker for a session that was just created. */
export function markNewSession(
	c: Context,
	rt: AuthRuntime,
	expiresAt: Date,
): void {
	const now = Date.now();
	markSessionFresh(
		c,
		rt,
		planSessionRefresh(
			rt.settings,
			{
				expiresAt: expiresAt.getTime(),
				createdAt: now,
				tokenExpiresAt: now + sessionLifetime(rt.settings) * 1000,
			},
			now,
		).nextRefreshAt,
		now,
	);
}

/** Extend a valid session when due, and synchronize its browser cookie when the freshness marker is missing. Returns the effective expiry and next refresh deadline. */
export async function refreshSession(
	c: Context,
	rt: AuthRuntime,
	token: string,
	payload: SessionPayload,
	session: StoredSession,
): Promise<SessionRefreshPlan> {
	const now = Date.now();
	const plan = planSessionRefresh(
		rt.settings,
		{
			expiresAt: Date.parse(session.expires_at),
			createdAt: Date.parse(session.created_at),
			tokenExpiresAt: payload.exp * 1000,
		},
		now,
	);
	if (plan.refreshed) {
		await rt.store.execute(
			`UPDATE ${rt.tables.sessions} SET expires_at = ? WHERE id = ? AND revoked = 0`,
			[new Date(plan.expiresAt).toISOString(), session.id],
		);
	}
	if (!fromCookie(c, token)) {
		return plan;
	}
	if (plan.refreshed || !getCookie(c, SESSION_FRESH_COOKIE)) {
		setCookie(
			c,
			SESSION_COOKIE,
			token,
			sessionCookieOptions(rt, secondsUntil(plan.expiresAt, now)),
		);
		markSessionFresh(c, rt, plan.nextRefreshAt, now);
	}
	return plan;
}

/** The cached user of the cookie session, while the session cache is valid. */
export function readSessionCache(
	c: Context,
	rt: AuthRuntime,
	token: string,
): PublicUser | null {
	if (sessionCookieCacheMaxAge(rt.settings) === 0 || !fromCookie(c, token)) {
		return null;
	}
	const payload = verifySessionToken(token, rt.secret);
	const cached = verifySessionCache(
		getCookie(c, SESSION_CACHE_COOKIE),
		rt.secret,
	);
	return payload && cached?.sid === payload.jti ? cached.user : null;
}

export function writeSessionCache(
	c: Context,
	rt: AuthRuntime,
	token: string,
	session: {
		sessionId: string;
		expiresAt: number;
		nextRefreshAt: number;
		user: PublicUser;
	},
): void {
	const maxAge = sessionCookieCacheMaxAge(rt.settings);
	if (maxAge === 0 || !fromCookie(c, token)) {
		return;
	}
	const ttl = Math.min(
		maxAge,
		Math.floor(
			(Math.min(session.expiresAt, session.nextRefreshAt) - Date.now()) / 1000,
		),
	);
	if (ttl <= 0) {
		return;
	}
	setCookie(
		c,
		SESSION_CACHE_COOKIE,
		signSessionCache(
			{ sid: session.sessionId, user: session.user },
			rt.secret,
			ttl,
		),
		sessionCookieOptions(rt, ttl),
	);
}

/** Drop the cached user, e.g. after a request that may have changed it. */
export function clearSessionCache(c: Context): void {
	if (getCookie(c, SESSION_CACHE_COOKIE) !== undefined) {
		deleteCookie(c, SESSION_CACHE_COOKIE, { path: "/" });
	}
}

export function clearSessionFresh(c: Context): void {
	if (getCookie(c, SESSION_FRESH_COOKIE) !== undefined) {
		deleteCookie(c, SESSION_FRESH_COOKIE, { path: "/" });
	}
}
