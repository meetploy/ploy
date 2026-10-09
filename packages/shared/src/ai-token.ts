const DEFAULT_SECRET = "ploy-ai-token-secret-key-change-in-production";
const DEFAULT_TTL_MS = 60 * 60 * 1000;

/** Placeholder values that must never sign tokens in production. */
const PLACEHOLDER_SECRETS = new Set([
	DEFAULT_SECRET,
	"change_this_ai_token_secret",
]);
const MIN_PRODUCTION_SECRET_LENGTH = 32;

export interface AITokenPayload {
	/** Token kind; separates AI tokens from sandbox scope tokens. */
	typ?: "ai";
	projectId: string;
	deploymentId?: string;
	exp: number;
}

/**
 * The shared secret behind AI tokens, sandbox tokens and derived per-project
 * keys. In production it must be set, at least 32 characters, and not a known
 * placeholder, rather than falling back to the well-known development default.
 */
export function getPloyTokenSecret(): string {
	const secret = process.env.PLOY_AI_TOKEN_SECRET;
	const production = process.env.NODE_ENV === "production";

	if (secret) {
		if (
			production &&
			(secret.length < MIN_PRODUCTION_SECRET_LENGTH ||
				PLACEHOLDER_SECRETS.has(secret))
		) {
			throw new Error(
				"PLOY_AI_TOKEN_SECRET must be a random value of at least 32 characters in production",
			);
		}
		return secret;
	}

	if (production) {
		throw new Error("PLOY_AI_TOKEN_SECRET must be set in production");
	}

	return DEFAULT_SECRET;
}

function isSecretConfigError(error: unknown): boolean {
	return (
		error instanceof Error && error.message.startsWith("PLOY_AI_TOKEN_SECRET")
	);
}

function isAITokenPayload(value: unknown): value is AITokenPayload {
	if (!value || typeof value !== "object") {
		return false;
	}

	const payload = value as Record<string, unknown>;
	// A sandbox scope token is signed with the same secret; reject its kind (or,
	// for tokens issued before `typ`, its organizationId) so it can't be replayed
	// as an AI token.
	if (payload.typ !== undefined && payload.typ !== "ai") {
		return false;
	}
	if ("organizationId" in payload) {
		return false;
	}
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
		typ: "ai",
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
		encoder.encode(getPloyTokenSecret()),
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

export interface AITokenDiagnostics {
	/** Whether the token decodes into a structurally valid payload. */
	format: "valid" | "malformed";
	/** Number of dot-separated segments found (a valid token has 2). */
	parts: number;
	/** True if the payload's exp is in the past; null if it couldn't be decoded. */
	expired: boolean | null;
	/** The projectId carried in the payload, if decodable. */
	projectId: string | null;
	/** Whether PLOY_AI_TOKEN_SECRET is set in this process's environment. */
	secretConfigured: boolean;
}

/**
 * Inspect a token WITHOUT verifying its signature, for diagnostics only.
 *
 * `verifyAIToken` collapses every failure mode (malformed, expired, and
 * signature mismatch) into a single `null`, which makes "Invalid or expired
 * token" 401s ambiguous in the proxy. This surfaces the distinction so callers
 * can log it: a structurally `valid`, non-`expired` token that still fails
 * verification means the signature didn't match — i.e. the verifier's
 * PLOY_AI_TOKEN_SECRET differs from the signer's (or one side is unset).
 */
export function diagnoseAIToken(token: string): AITokenDiagnostics {
	const secretConfigured = Boolean(process.env.PLOY_AI_TOKEN_SECRET);
	const parts = token.split(".");

	if (parts.length !== 2 || !parts[0] || !parts[1]) {
		return {
			format: "malformed",
			parts: parts.length,
			expired: null,
			projectId: null,
			secretConfigured,
		};
	}

	try {
		const payload = JSON.parse(base64UrlDecode(parts[0]));
		if (!isAITokenPayload(payload)) {
			return {
				format: "malformed",
				parts: 2,
				expired: null,
				projectId: null,
				secretConfigured,
			};
		}

		return {
			format: "valid",
			parts: 2,
			expired: payload.exp <= Date.now(),
			projectId: payload.projectId,
			secretConfigured,
		};
	} catch {
		return {
			format: "malformed",
			parts: 2,
			expired: null,
			projectId: null,
			secretConfigured,
		};
	}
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
			encoder.encode(getPloyTokenSecret()),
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

		if (payload.exp <= Date.now()) {
			return null;
		}

		return payload;
	} catch (error) {
		if (isSecretConfigError(error)) {
			throw error;
		}

		return null;
	}
}
