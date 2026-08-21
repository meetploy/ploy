const DEFAULT_SECRET = "ploy-internal-api-secret-change-in-production";
const MAX_REQUEST_AGE_MS = 30_000;

export const INTERNAL_API_TIMESTAMP_HEADER = "X-Ploy-Internal-Timestamp";
export const INTERNAL_API_SIGNATURE_HEADER = "X-Ploy-Internal-Signature";

function getSigningInput(
	method: string,
	url: string,
	timestamp: string,
): string {
	const parsedUrl = new URL(url);
	return `${timestamp}\n${method.toUpperCase()}\n${parsedUrl.pathname}${parsedUrl.search}`;
}

function base64UrlEncode(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function base64UrlDecode(value: string): ArrayBuffer | null {
	try {
		const padded = value + "=".repeat((4 - (value.length % 4)) % 4);
		return Uint8Array.from(
			atob(padded.replace(/-/g, "+").replace(/_/g, "/")),
			(character) => character.charCodeAt(0),
		).buffer;
	} catch {
		return null;
	}
}

async function importSigningKey(secret: string): Promise<CryptoKey> {
	return await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign", "verify"],
	);
}

export function getInternalApiSecret(
	secret: string | undefined,
	nodeEnv: string | undefined,
): string {
	if (secret) {
		return secret;
	}

	if (nodeEnv === "production") {
		throw new Error("PLOY_INTERNAL_API_SECRET must be set in production");
	}

	return DEFAULT_SECRET;
}

export async function createInternalApiAuthHeaders(
	method: string,
	url: string,
	secret: string,
	now = Date.now(),
): Promise<Headers> {
	const timestamp = String(now);
	const signature = await crypto.subtle.sign(
		"HMAC",
		await importSigningKey(secret),
		new TextEncoder().encode(getSigningInput(method, url, timestamp)),
	);
	const headers = new Headers();
	headers.set(INTERNAL_API_TIMESTAMP_HEADER, timestamp);
	headers.set(
		INTERNAL_API_SIGNATURE_HEADER,
		base64UrlEncode(new Uint8Array(signature)),
	);
	return headers;
}

export async function verifyInternalApiRequest(
	request: Request,
	secret: string,
	now = Date.now(),
): Promise<boolean> {
	const timestamp = request.headers.get(INTERNAL_API_TIMESTAMP_HEADER);
	const signature = request.headers.get(INTERNAL_API_SIGNATURE_HEADER);
	if (!timestamp || !/^\d{13}$/.test(timestamp) || !signature) {
		return false;
	}

	const timestampMs = Number(timestamp);
	if (
		!Number.isSafeInteger(timestampMs) ||
		Math.abs(now - timestampMs) > MAX_REQUEST_AGE_MS
	) {
		return false;
	}

	const signatureBytes = base64UrlDecode(signature);
	if (!signatureBytes) {
		return false;
	}

	return await crypto.subtle.verify(
		"HMAC",
		await importSigningKey(secret),
		signatureBytes,
		new TextEncoder().encode(
			getSigningInput(request.method, request.url, timestamp),
		),
	);
}
