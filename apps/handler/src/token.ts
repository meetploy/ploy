/**
 * Simple signed token for AI request context.
 * Uses HMAC-SHA256 for signing with URL-safe base64 encoding.
 */

// Secret key for signing tokens - in production this should be from env
const SECRET_KEY = "ploy-ai-token-secret-key-change-in-production";

interface TokenPayload {
	projectId: string;
	deploymentId: string;
	exp: number; // expiration timestamp
}

// URL-safe base64 encode (replaces + with - and / with _)
function base64UrlEncode(str: string): string {
	return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// URL-safe base64 decode
function base64UrlDecode(str: string): string {
	// Add back padding
	const padded = str + "=".repeat((4 - (str.length % 4)) % 4);
	return atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
}

/**
 * Create a signed token containing project context.
 * Token format: base64url(payload).base64url(signature)
 */
export async function createToken(
	projectId: string,
	deploymentId: string,
): Promise<string> {
	const payload: TokenPayload = {
		projectId,
		deploymentId,
		exp: Date.now() + 60 * 60 * 1000, // 1 hour expiration
	};

	const payloadStr = JSON.stringify(payload);
	const payloadB64 = base64UrlEncode(payloadStr);

	// Create HMAC signature
	const encoder = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(SECRET_KEY),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);

	const signature = await crypto.subtle.sign(
		"HMAC",
		key,
		encoder.encode(payloadB64),
	);

	const signatureB64 = base64UrlEncode(
		String.fromCharCode(...new Uint8Array(signature)),
	);

	return `${payloadB64}.${signatureB64}`;
}

/**
 * Verify and decode a signed token.
 * Returns the payload if valid, null if invalid or expired.
 */
export async function verifyToken(token: string): Promise<TokenPayload | null> {
	try {
		const [payloadB64, signatureB64] = token.split(".");
		if (!payloadB64 || !signatureB64) {
			return null;
		}

		// Verify signature
		const encoder = new TextEncoder();
		const key = await crypto.subtle.importKey(
			"raw",
			encoder.encode(SECRET_KEY),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["verify"],
		);

		const signatureBytes = Uint8Array.from(base64UrlDecode(signatureB64), (c) =>
			c.charCodeAt(0),
		);

		const isValid = await crypto.subtle.verify(
			"HMAC",
			key,
			signatureBytes,
			encoder.encode(payloadB64),
		);

		if (!isValid) {
			return null;
		}

		// Decode payload
		const payloadStr = base64UrlDecode(payloadB64);
		const payload = JSON.parse(payloadStr) as TokenPayload;

		// Check expiration
		if (payload.exp < Date.now()) {
			return null;
		}

		return payload;
	} catch {
		return null;
	}
}
