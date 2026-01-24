import crypto from "node:crypto";

import { id } from "@steebchen/id";

export interface JWTPayload {
	sub: string; // user id
	email: string;
	iat: number; // issued at (seconds)
	exp: number; // expiration (seconds)
	type: "access" | "refresh";
}

export interface DecodedJWT {
	header: { alg: string; typ: string };
	payload: JWTPayload;
	signature: string;
}

const ACCESS_TOKEN_TTL_SECONDS = 60 * 60; // 1 hour
const REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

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
		const header = JSON.parse(base64UrlDecode(headerEncoded).toString());
		const payload = JSON.parse(
			base64UrlDecode(payloadEncoded).toString(),
		) as JWTPayload;

		return { header, payload, signature };
	} catch {
		return null;
	}
}

/**
 * Create an access token for a user
 */
export function createAccessToken(
	userId: string,
	email: string,
	secret: string,
): string {
	const now = Math.floor(Date.now() / 1000);
	const payload: JWTPayload = {
		sub: userId,
		email,
		iat: now,
		exp: now + ACCESS_TOKEN_TTL_SECONDS,
		type: "access",
	};
	return createJWT(payload, secret);
}

/**
 * Create a refresh token for a user
 */
export function createRefreshToken(
	userId: string,
	email: string,
	secret: string,
): { token: string; tokenId: string; expiresAt: Date } {
	const now = Math.floor(Date.now() / 1000);
	const tokenId = id();
	const payload: JWTPayload = {
		sub: userId,
		email,
		iat: now,
		exp: now + REFRESH_TOKEN_TTL_SECONDS,
		type: "refresh",
	};

	// Include token ID in the payload for revocation tracking
	const extendedPayload = { ...payload, jti: tokenId };
	const header = { alg: "HS256", typ: "JWT" };
	const headerEncoded = base64UrlEncode(JSON.stringify(header));
	const payloadEncoded = base64UrlEncode(JSON.stringify(extendedPayload));
	const dataToSign = `${headerEncoded}.${payloadEncoded}`;
	const signature = createSignature(dataToSign, secret);
	const token = `${dataToSign}.${signature}`;

	return {
		token,
		tokenId,
		expiresAt: new Date((now + REFRESH_TOKEN_TTL_SECONDS) * 1000),
	};
}

/**
 * Verify an access token and return the payload
 */
export function verifyAccessToken(
	token: string,
	secret: string,
): JWTPayload | null {
	const decoded = verifyJWT(token, secret);
	if (!decoded) {
		return null;
	}

	const { payload } = decoded;

	// Check token type
	if (payload.type !== "access") {
		return null;
	}

	// Check expiration
	const now = Math.floor(Date.now() / 1000);
	if (payload.exp < now) {
		return null;
	}

	return payload;
}

/**
 * Verify a refresh token and return the payload with token ID
 */
export function verifyRefreshToken(
	token: string,
	secret: string,
): (JWTPayload & { jti: string }) | null {
	const decoded = verifyJWT(token, secret);
	if (!decoded) {
		return null;
	}

	const payload = decoded.payload as JWTPayload & { jti?: string };

	// Check token type
	if (payload.type !== "refresh") {
		return null;
	}

	// Check expiration
	const now = Math.floor(Date.now() / 1000);
	if (payload.exp < now) {
		return null;
	}

	// Ensure token ID exists
	if (!payload.jti) {
		return null;
	}

	return payload as JWTPayload & { jti: string };
}

/**
 * Hash a refresh token for storage
 */
export function hashToken(token: string): string {
	return crypto.createHash("sha256").update(token).digest("hex");
}
