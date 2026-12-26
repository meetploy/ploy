import {
	createHash,
	createHmac,
	randomBytes,
	randomInt,
	timingSafeEqual,
} from "node:crypto";

import { AUTH_SESSION_DEFAULTS, AUTH_SESSION_LIMITS } from "@meetploy/shared";

import type { PublicUser, AuthRuntime } from "./types.js";

export const DEFAULT_SESSION_EXPIRY = AUTH_SESSION_DEFAULTS.expiry;
/** A used session is extended at most this often by default. */
export const DEFAULT_SESSION_UPDATE_AGE = AUTH_SESSION_DEFAULTS.updateAge;
/** No session outlives this: the longest browsers keep a cookie. */
export const MAX_SESSION_LIFETIME = AUTH_SESSION_LIMITS.maxLifetime.max;
export const MAX_SESSION_COOKIE_CACHE_AGE =
	AUTH_SESSION_LIMITS.cookieCacheMaxAge.max;
export const SESSION_COOKIE = "ploy_session";
/** Signed copy of the session's user; see `sessionCookieCacheMaxAge`. */
export const SESSION_CACHE_COOKIE = "ploy_session_data";
/**
 * Present until the session is due for a refresh, so middleware that cannot
 * set cookies itself knows when to call `/me` and pass on the refreshed cookie.
 */
export const SESSION_FRESH_COOKIE = "ploy_session_fresh";
export const FLOW_COOKIE = "ploy_auth_flow";
export const FLOW_TTL_SECONDS = 10 * 60;
/** Set after a password sign-up or sign-in that still needs verification. */
export const PENDING_VERIFICATION_COOKIE = "ploy_auth_verify";
export const EMAIL_VERIFICATION_TTL_SECONDS = 24 * 60 * 60;
export const PASSWORD_RESET_TTL_SECONDS = 60 * 60;
export const MAGIC_LINK_TTL_SECONDS = 15 * 60;
export const EMAIL_CODE_TTL_SECONDS = 10 * 60;
/** Guesses allowed per sign-in code before it is invalidated. */
export const EMAIL_CODE_MAX_ATTEMPTS = 5;
export const EMAIL_CODE_LENGTH = 6;

export interface SessionPayload {
	sub: string;
	email: string;
	iat: number;
	exp: number;
	jti: string;
	cookieDomain?: string | null;
	/** Random per access token, so two minted in one second still differ. */
	ati?: string;
}

function sign(data: string, key: string | Buffer): string {
	return createHmac("sha256", key).update(data).digest("base64url");
}

function safeEqual(a: string, b: string): boolean {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	return left.length === right.length && timingSafeEqual(left, right);
}

function encodeJson(value: unknown): string {
	return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function decodeJson<T>(value: string): T | null {
	try {
		return JSON.parse(Buffer.from(value, "base64url").toString()) as T;
	} catch {
		return null;
	}
}

export function randomId(bytes = 16): string {
	return randomBytes(bytes).toString("base64url");
}

/**
 * Create an HS256 JWT session token. The `jti` is the session row id so the
 * token can be revoked server-side. The session expires after
 * `expiresInSeconds` unless it is extended; the token itself stops working
 * after `lifetimeSeconds`, the longest the session may be extended to.
 */
export function createSessionToken(
	userId: string,
	email: string,
	secret: string,
	expiresInSeconds: number = DEFAULT_SESSION_EXPIRY,
	cookieDomain?: string | null,
	lifetimeSeconds: number = expiresInSeconds,
): { token: string; sessionId: string; expiresAt: Date } {
	const now = Math.floor(Date.now() / 1000);
	const sessionId = randomId();
	return {
		token: signSessionJwt(
			{
				sub: userId,
				email,
				iat: now,
				exp: now + Math.max(lifetimeSeconds, expiresInSeconds),
				jti: sessionId,
				...(cookieDomain ? { cookieDomain } : {}),
			},
			secret,
		),
		sessionId,
		expiresAt: new Date((now + expiresInSeconds) * 1000),
	};
}

function signSessionJwt(payload: SessionPayload, secret: string): string {
	const data = `${encodeJson({ alg: "HS256", typ: "JWT" })}.${encodeJson(payload)}`;
	return `${data}.${sign(data, secret)}`;
}

/**
 * A native session's access token: the same session JWT as the cookie
 * carries, but valid only for `ttlSeconds`. The session itself lives on and
 * is renewed with its refresh token.
 */
export function createAccessToken(
	userId: string,
	email: string,
	secret: string,
	sessionId: string,
	ttlSeconds: number,
): { token: string; expiresAt: Date } {
	const now = Math.floor(Date.now() / 1000);
	return {
		token: signSessionJwt(
			{
				sub: userId,
				email,
				iat: now,
				exp: now + ttlSeconds,
				jti: sessionId,
				ati: randomId(9),
			},
			secret,
		),
		expiresAt: new Date((now + ttlSeconds) * 1000),
	};
}

/** Prefix that tells refresh tokens apart from access tokens. */
export const REFRESH_TOKEN_PREFIX = "ploy_rt_";

/** An opaque 256-bit refresh token. Only its SHA-256 is stored. */
export function createRefreshToken(): string {
	return `${REFRESH_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function verifySessionToken(
	token: string,
	secret: string,
	options: { allowExpired?: boolean } = {},
): SessionPayload | null {
	const parts = token.split(".");
	if (parts.length !== 3) {
		return null;
	}
	const [header, body, signature] = parts;
	if (!safeEqual(signature, sign(`${header}.${body}`, secret))) {
		return null;
	}
	const decodedHeader = decodeJson<{ alg?: string }>(header);
	if (decodedHeader?.alg !== "HS256") {
		return null;
	}
	const payload = decodeJson<Partial<SessionPayload>>(body);
	if (
		!payload ||
		typeof payload.sub !== "string" ||
		typeof payload.exp !== "number" ||
		typeof payload.jti !== "string" ||
		(!options.allowExpired && payload.exp <= Math.floor(Date.now() / 1000))
	) {
		return null;
	}
	return payload as SessionPayload;
}

/** Session tokens are stored as SHA-256 digests, never in plaintext. */
export function hashToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

/**
 * A signing key derived from the project secret for one purpose, so a token
 * minted for one purpose can never be replayed for another.
 */
function derivedKey(secret: string, purpose: string): Buffer {
	return createHmac("sha256", secret)
		.update(`ploy-auth-${purpose}:v1`)
		.digest();
}

function signPayload(value: object, key: Buffer, ttlSeconds: number): string {
	const body = encodeJson({
		...value,
		exp: Math.floor(Date.now() / 1000) + ttlSeconds,
	});
	return `${body}.${sign(body, key)}`;
}

function verifyPayload<T extends object>(
	token: string | undefined,
	key: Buffer,
): T | null {
	if (!token) {
		return null;
	}
	const [body, signature, extra] = token.split(".");
	if (
		!body ||
		!signature ||
		extra !== undefined ||
		!safeEqual(signature, sign(body, key))
	) {
		return null;
	}
	const value = decodeJson<T & { exp?: number }>(body);
	if (!value || typeof value.exp !== "number") {
		return null;
	}
	if (value.exp <= Math.floor(Date.now() / 1000)) {
		return null;
	}
	return value;
}

/**
 * Sign a short-lived value (OAuth state, PKCE verifier, WebAuthn challenge)
 * for a cookie. The key is derived from the project secret so a flow token can
 * never be replayed as a session token.
 */
export function signFlow<T extends object>(
	value: T,
	secret: string,
	ttlSeconds: number = FLOW_TTL_SECONDS,
): string {
	return signPayload(value, derivedKey(secret, "flow"), ttlSeconds);
}

export function verifyFlow<T extends object>(
	token: string | undefined,
	secret: string,
): T | null {
	return verifyPayload<T>(token, derivedKey(secret, "flow"));
}

interface SessionCachePayload {
	sid: string;
	user: PublicUser;
}

/**
 * Signed copy of a session's user for the session cache cookie, so `/me` can
 * answer without a database read until it expires.
 */
export function signSessionCache(
	value: SessionCachePayload,
	secret: string,
	ttlSeconds: number,
): string {
	return signPayload(value, derivedKey(secret, "session-cache"), ttlSeconds);
}

export function verifySessionCache(
	token: string | undefined,
	secret: string,
): SessionCachePayload | null {
	const payload = verifyPayload<Partial<SessionCachePayload>>(
		token,
		derivedKey(secret, "session-cache"),
	);
	if (
		typeof payload?.sid !== "string" ||
		typeof payload.user !== "object" ||
		!payload.user
	) {
		return null;
	}
	return { sid: payload.sid, user: payload.user };
}

/**
 * A sign-in link token that knows when it expires, for a project with request
 * logs off, whose database only keeps the hour.
 */
export function createDatedLinkToken(
	secret: string,
	ttlSeconds: number,
): string {
	return signPayload(
		{ id: randomId(32) },
		derivedKey(secret, "magic-link"),
		ttlSeconds,
	);
}

/** False for a token of `createDatedLinkToken` that expired. */
export function isLinkTokenCurrent(token: string, secret: string): boolean {
	return (
		!token.includes(".") ||
		verifyPayload(token, derivedKey(secret, "magic-link")) !== null
	);
}

interface EmailVerificationPayload {
	sub: string;
	email: string;
}

/** Link token proving the holder received mail at `email` (24 hours). */
export function createEmailVerificationToken(
	userId: string,
	email: string,
	secret: string,
	ttlSeconds: number = EMAIL_VERIFICATION_TTL_SECONDS,
): string {
	return signPayload(
		{ sub: userId, email } satisfies EmailVerificationPayload,
		derivedKey(secret, "email-verify"),
		ttlSeconds,
	);
}

export function verifyEmailVerificationToken(
	token: string | undefined,
	secret: string,
): EmailVerificationPayload | null {
	const payload = verifyPayload<Partial<EmailVerificationPayload>>(
		token,
		derivedKey(secret, "email-verify"),
	);
	if (typeof payload?.sub !== "string" || typeof payload.email !== "string") {
		return null;
	}
	return { sub: payload.sub, email: payload.email };
}

/**
 * Fingerprint of the stored password hash. A reset token carries it, so the
 * token stops working once the password changes, including through itself.
 */
export function passwordFingerprint(
	passwordHash: string,
	secret: string,
): string {
	return sign(passwordHash, derivedKey(secret, "password-fingerprint")).slice(
		0,
		22,
	);
}

interface PendingVerificationPayload {
	sub: string;
	fp: string;
	cookieDomain?: string | null;
}

/**
 * Cookie proving this browser just presented the password of an account that
 * still has to verify its email. The verification link signs in only where it
 * is present, so the link alone (a forwarded mail, a mail scanner) never does.
 */
export function createPendingVerificationToken(
	userId: string,
	passwordHash: string,
	secret: string,
	cookieDomain: string | null,
	ttlSeconds: number = EMAIL_VERIFICATION_TTL_SECONDS,
): string {
	return signPayload(
		{
			sub: userId,
			fp: passwordFingerprint(passwordHash, secret),
			cookieDomain,
		} satisfies PendingVerificationPayload,
		derivedKey(secret, "pending-verification"),
		ttlSeconds,
	);
}

/**
 * The pending verification in `token`, or null. `matches` must be given the
 * user's stored hash: a cookie minted before a password change is rejected.
 */
export function verifyPendingVerificationToken(
	token: string | undefined,
	secret: string,
): {
	sub: string;
	cookieDomain?: string | null;
	matches: (currentPasswordHash: string) => boolean;
} | null {
	const payload = verifyPayload<Partial<PendingVerificationPayload>>(
		token,
		derivedKey(secret, "pending-verification"),
	);
	if (typeof payload?.sub !== "string" || typeof payload.fp !== "string") {
		return null;
	}
	const fp = payload.fp;
	return {
		sub: payload.sub,
		cookieDomain: payload.cookieDomain,
		matches: (currentPasswordHash) =>
			currentPasswordHash !== "" &&
			safeEqual(fp, passwordFingerprint(currentPasswordHash, secret)),
	};
}

interface PasswordResetPayload {
	sub: string;
	fp: string;
}

/** Single-use password reset token (1 hour). */
export function createPasswordResetToken(
	userId: string,
	passwordHash: string,
	secret: string,
	ttlSeconds: number = PASSWORD_RESET_TTL_SECONDS,
): string {
	return signPayload(
		{
			sub: userId,
			fp: passwordFingerprint(passwordHash, secret),
		} satisfies PasswordResetPayload,
		derivedKey(secret, "password-reset"),
		ttlSeconds,
	);
}

/**
 * The user id of a valid reset token. `currentPasswordHash` must be the
 * user's stored hash: a token minted for an earlier password is rejected.
 */
export function verifyPasswordResetToken(
	token: string | undefined,
	secret: string,
): { sub: string; matches: (currentPasswordHash: string) => boolean } | null {
	const payload = verifyPayload<Partial<PasswordResetPayload>>(
		token,
		derivedKey(secret, "password-reset"),
	);
	if (typeof payload?.sub !== "string" || typeof payload.fp !== "string") {
		return null;
	}
	const fp = payload.fp;
	return {
		sub: payload.sub,
		matches: (currentPasswordHash) =>
			currentPasswordHash !== "" &&
			safeEqual(fp, passwordFingerprint(currentPasswordHash, secret)),
	};
}

/** A uniformly random 6-digit sign-in code. */
export function createEmailCode(): string {
	return String(randomInt(0, 10 ** EMAIL_CODE_LENGTH)).padStart(
		EMAIL_CODE_LENGTH,
		"0",
	);
}

/**
 * Stored form of a sign-in code: keyed with the project secret, so the small
 * code space cannot be brute-forced from a leaked table, and bound to its row.
 */
export function hashEmailCode(
	rowId: string,
	code: string,
	secret: string,
): string {
	return sign(`${rowId}:${code}`, derivedKey(secret, "email-code"));
}

/** Constant-time check of a submitted code against its stored hash. */
export function emailCodeMatches(
	storedHash: string,
	rowId: string,
	code: string,
	secret: string,
): boolean {
	return safeEqual(storedHash, hashEmailCode(rowId, code, secret));
}
export function isCookieDomainTrusted(
	value: { cookieDomain?: string | null },
	cookieDomain: string | null | undefined,
): boolean {
	return !value.cookieDomain || value.cookieDomain === cookieDomain;
}
export function sharedSessionCookie(
	cookieHeader: string | undefined,
	secret: string,
	domain: string | null | undefined,
): string | undefined {
	if (!domain) {
		return undefined;
	}
	const prefix = `${SESSION_COOKIE}=`;
	for (const part of (cookieHeader ?? "").split(";")) {
		const pair = part.trim();
		if (!pair.startsWith(prefix)) {
			continue;
		}
		const token = pair.slice(prefix.length);
		if (verifySessionToken(token, secret)?.cookieDomain === domain) {
			return token;
		}
	}
	return undefined;
}
/** An explicit null revokes sharing; only undefined permits the legacy fallback. */
export function sessionCookieDomain(
	rt: Pick<AuthRuntime, "cookieDomain" | "validatedCookieDomain">,
): string | null | undefined {
	return rt.validatedCookieDomain === undefined
		? rt.cookieDomain
		: rt.validatedCookieDomain;
}
