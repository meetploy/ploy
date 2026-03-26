const DEFAULT_SECRET = "ploy-ai-token-secret-key-change-in-production";
const DEFAULT_TTL_MS = 60 * 60 * 1000;

export interface AITokenPayload {
	projectId: string;
	deploymentId?: string;
	exp: number;
}

function getSecretKey(): string {
	const secret = process.env.PLOY_AI_TOKEN_SECRET;

	if (secret) {
		return secret;
	}

	if (process.env.NODE_ENV === "production") {
		throw new Error("PLOY_AI_TOKEN_SECRET must be set in production");
	}

	return DEFAULT_SECRET;
}

function isAITokenPayload(value: unknown): value is AITokenPayload {
	if (!value || typeof value !== "object") {
		return false;
	}

	const payload = value as Record<string, unknown>;
	return (
		typeof payload.projectId === "string" &&
		typeof payload.exp === "number" &&
		Number.isFinite(payload.exp) &&
		(payload.deploymentId === undefined ||
			typeof payload.deploymentId === "string")
	);
}

function base64UrlEncode(str: string): string {
	return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(str: string): string {
	const padded = str + "=".repeat((4 - (str.length % 4)) % 4);
	return atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
}

export async function createAIToken(
	projectId: string,
	deploymentId?: string,
	ttlMs = DEFAULT_TTL_MS,
): Promise<string> {
	const payload: AITokenPayload = {
		projectId,
		exp: Date.now() + ttlMs,
	};

	if (deploymentId) {
		payload.deploymentId = deploymentId;
	}

	const payloadStr = JSON.stringify(payload);
	const payloadB64 = base64UrlEncode(payloadStr);
	const encoder = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(getSecretKey()),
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

export async function verifyAIToken(
	token: string,
): Promise<AITokenPayload | null> {
	try {
		const parts = token.split(".");
		if (parts.length !== 2) {
			return null;
		}

		const [payloadB64, signatureB64] = parts;
		if (!payloadB64 || !signatureB64) {
			return null;
		}

		const encoder = new TextEncoder();
		const key = await crypto.subtle.importKey(
			"raw",
			encoder.encode(getSecretKey()),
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

		const payloadStr = base64UrlDecode(payloadB64);
		const payload = JSON.parse(payloadStr);

		if (!isAITokenPayload(payload)) {
			return null;
		}

		if (payload.exp < Date.now()) {
			return null;
		}

		return payload;
	} catch (error) {
		if (
			error instanceof Error &&
			error.message === "PLOY_AI_TOKEN_SECRET must be set in production"
		) {
			throw error;
		}

		return null;
	}
}
