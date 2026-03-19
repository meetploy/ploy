const DEFAULT_SECRET = "ploy-ai-token-secret-key-change-in-production";
const DEFAULT_TTL_MS = 60 * 60 * 1000;

export interface AITokenPayload {
	projectId: string;
	deploymentId?: string;
	exp: number;
}

function getSecretKey(): string {
	return process.env.PLOY_AI_TOKEN_SECRET ?? DEFAULT_SECRET;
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
		const [payloadB64, signatureB64] = token.split(".");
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
		const payload = JSON.parse(payloadStr) as AITokenPayload;

		if (payload.exp < Date.now()) {
			return null;
		}

		return payload;
	} catch {
		return null;
	}
}
