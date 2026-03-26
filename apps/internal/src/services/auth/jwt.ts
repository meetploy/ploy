import crypto from "node:crypto";

import { id } from "@steebchen/id";

export interface JWTPayload {
	sub: string; // user id
	email: string;
	iat: number; // issued at (seconds)
	exp: number; // expiration (seconds)
	jti?: string; // session id for revocation tracking
}

export interface DecodedJWT {
	header: { alg: string; typ: string };
	payload: JWTPayload;
	signature: string;
}

export const SESSION_TOKEN_EXPIRY = 60 * 60 * 24 * 7; // 7 days

/**
 * Base64url encode a buffer or string
 */
function base64UrlEncode(data: Buffer | string): string {
	const buffer = typeof data === "string" ? Buffer.from(data) : data;
	return buffer
		.toString("base64")
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=/g, "");
}

/**
 * Base64url decode a string
 */
function base64UrlDecode(data: string): Buffer {
	const base64 = data.replace(/-/g, "+").replace(/_/g, "/");
	const padding = "=".repeat((4 - (base64.length % 4)) % 4);
	return Buffer.from(base64 + padding, "base64");
}

/**
 * Create HMAC-SHA256 signature
 */
function createSignature(data: string, secret: string): string {
	const hmac = crypto.createHmac("sha256", secret);
	hmac.update(data);
	return base64UrlEncode(hmac.digest());
}

/**
 * Create a JWT token
 */
function createJWT(payload: JWTPayload, secret: string): string {
	const header = { alg: "HS256", typ: "JWT" };
	const headerEncoded = base64UrlEncode(JSON.stringify(header));
	const payloadEncoded = base64UrlEncode(JSON.stringify(payload));
	const dataToSign = `${headerEncoded}.${payloadEncoded}`;
	const signature = createSignature(dataToSign, secret);
	return `${dataToSign}.${signature}`;
}

/**
 * Verify and decode a JWT token
 */
function verifyJWT(token: string, secret: string): DecodedJWT | null {
	const parts = token.split(".");
	if (parts.length !== 3) {
		return null;
	}

	const [headerEncoded, payloadEncoded, signature] = parts;
	const dataToSign = `${headerEncoded}.${payloadEncoded}`;
	const expectedSignature = createSignature(dataToSign, secret);

	// Timing-safe comparison
	if (
		signature.length !== expectedSignature.length ||
		!crypto.timingSafeEqual(
			Buffer.from(signature),
			Buffer.from(expectedSignature),
		)
	) {
		return null;
	}

	try {
		const header = JSON.parse(base64UrlDecode(headerEncoded).toString()) as {
			alg: string;
			typ: string;
		};
		const payload = JSON.parse(
			base64UrlDecode(payloadEncoded).toString(),
		) as JWTPayload;

		return { header, payload, signature };
	} catch {
		return null;
	}
}

/**
 * Create a session token for a user
 */
export function createSessionToken(
	userId: string,
	email: string,
	secret: string,
): { token: string; sessionId: string; expiresAt: Date } {
	const now = Math.floor(Date.now() / 1000);
	const sessionId = id();
	const payload: JWTPayload = {
		sub: userId,
		email,
		iat: now,
		exp: now + SESSION_TOKEN_EXPIRY,
		jti: sessionId,
	};
	const token = createJWT(payload, secret);

	return {
		token,
		sessionId,
		expiresAt: new Date((now + SESSION_TOKEN_EXPIRY) * 1000),
	};
}

/**
 * Verify a session token and return the payload
 */
export function verifySessionToken(
	token: string,
	secret: string,
): (JWTPayload & { jti: string }) | null {
	const decoded = verifyJWT(token, secret);
	if (!decoded) {
		return null;
	}

	const payload = decoded.payload as JWTPayload & { jti?: string };

	// Check expiration
	const now = Math.floor(Date.now() / 1000);
	if (payload.exp < now) {
		return null;
	}

	// Ensure session ID exists
	if (!payload.jti) {
		return null;
	}

	return payload as JWTPayload & { jti: string };
}

/**
 * Hash a session token for storage
 */
export function hashToken(token: string): string {
	return crypto.createHash("sha256").update(token).digest("hex");
}
