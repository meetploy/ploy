import {
	createHash,
	createHmac,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";

export const DEFAULT_SESSION_EXPIRY = 60 * 60 * 24 * 7;
export const SESSION_COOKIE = "ploy_session";
export const FLOW_COOKIE = "ploy_auth_flow";
export const FLOW_TTL_SECONDS = 10 * 60;

export interface SessionPayload {
	sub: string;
	email: string;
	iat: number;
	exp: number;
	jti: string;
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
 * token can be revoked server-side.
 */
export function createSessionToken(
	userId: string,
	email: string,
	secret: string,
	expiresInSeconds: number = DEFAULT_SESSION_EXPIRY,
): { token: string; sessionId: string; expiresAt: Date } {
	const now = Math.floor(Date.now() / 1000);
	const sessionId = randomId();
	const payload: SessionPayload = {
		sub: userId,
		email,
		iat: now,
		exp: now + expiresInSeconds,
		jti: sessionId,
	};
	const data = `${encodeJson({ alg: "HS256", typ: "JWT" })}.${encodeJson(payload)}`;
	return {
		token: `${data}.${sign(data, secret)}`,
		sessionId,
		expiresAt: new Date(payload.exp * 1000),
	};
}

export function verifySessionToken(
	token: string,
	secret: string,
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
		payload.exp < Math.floor(Date.now() / 1000)
	) {
		return null;
	}
	return payload as SessionPayload;
}

/** Session tokens are stored as SHA-256 digests, never in plaintext. */
export function hashToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

function flowKey(secret: string): Buffer {
	return createHmac("sha256", secret).update("ploy-auth-flow:v1").digest();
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
	const body = encodeJson({
		...value,
		exp: Math.floor(Date.now() / 1000) + ttlSeconds,
	});
	return `${body}.${sign(body, flowKey(secret))}`;
}

export function verifyFlow<T extends object>(
	token: string | undefined,
	secret: string,
): T | null {
	if (!token) {
		return null;
	}
	const [body, signature] = token.split(".");
	if (
		!body ||
		!signature ||
		!safeEqual(signature, sign(body, flowKey(secret)))
	) {
		return null;
	}
	const value = decodeJson<T & { exp?: number }>(body);
	if (!value || typeof value.exp !== "number") {
		return null;
	}
	if (value.exp < Math.floor(Date.now() / 1000)) {
		return null;
	}
	return value;
}
