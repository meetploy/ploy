// Signed scope token for sandbox control-plane calls. The handler mints one per
// worker (encoding the deployment's real org/project/deployment) and injects it
// as PLOY_SANDBOX_TOKEN; apps/api mints one for the scope it authorized. The
// control plane verifies it and derives the trusted scope from it instead of
// trusting the request body — otherwise any worker could forge a projectId and
// act on another tenant's sandbox. Mirrors ai-token.ts (HMAC-SHA256).
const DEFAULT_SECRET = "ploy-ai-token-secret-key-change-in-production";
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export interface SandboxTokenPayload {
	organizationId: string;
	projectId: string;
	deploymentId?: string;
	exp: number;
}

function getSecretKey(): string {
	// Shared with the AI token so a single secret configures both.
	const secret = process.env.PLOY_AI_TOKEN_SECRET;
	if (secret) {
		return secret;
	}
	if (process.env.NODE_ENV === "production") {
		throw new Error("PLOY_AI_TOKEN_SECRET must be set in production");
	}
	return DEFAULT_SECRET;
}

function isSandboxTokenPayload(value: unknown): value is SandboxTokenPayload {
	if (!value || typeof value !== "object") {
		return false;
	}
	const payload = value as Record<string, unknown>;
	return (
		typeof payload.organizationId === "string" &&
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

export async function createSandboxToken(
	organizationId: string,
	projectId: string,
	deploymentId?: string,
	ttlMs = DEFAULT_TTL_MS,
): Promise<string> {
	const payload: SandboxTokenPayload = {
		organizationId,
		projectId,
		exp: Date.now() + ttlMs,
	};
	if (deploymentId) {
		payload.deploymentId = deploymentId;
	}

	const payloadB64 = base64UrlEncode(JSON.stringify(payload));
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

export async function verifySandboxToken(
	token: string,
): Promise<SandboxTokenPayload | null> {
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

		const payload: unknown = JSON.parse(base64UrlDecode(payloadB64));
		if (!isSandboxTokenPayload(payload)) {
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
