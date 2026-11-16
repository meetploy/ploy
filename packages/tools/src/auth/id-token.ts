import {
	createHash,
	createPublicKey,
	timingSafeEqual,
	verify,
	type JsonWebKey,
	type KeyObject,
} from "node:crypto";

import type { OAuthProfile } from "./oauth.js";

/** Providers whose native SDKs hand the app an OpenID Connect ID token. */
export const ID_TOKEN_PROVIDERS = ["google", "apple"] as const;

export type IdTokenProvider = (typeof ID_TOKEN_PROVIDERS)[number];

export function isIdTokenProvider(value: string): value is IdTokenProvider {
	return (ID_TOKEN_PROVIDERS as readonly string[]).includes(value);
}

const ISSUERS: Record<IdTokenProvider, readonly string[]> = {
	google: ["https://accounts.google.com", "accounts.google.com"],
	apple: ["https://appleid.apple.com"],
};

export const PROVIDER_JWKS_URLS: Record<IdTokenProvider, string> = {
	google: "https://www.googleapis.com/oauth2/v3/certs",
	apple: "https://appleid.apple.com/auth/keys",
};

/** Tolerated clock difference between Ploy and the provider. */
export const ID_TOKEN_CLOCK_SKEW_SECONDS = 60;
/** Oldest ID token accepted for sign-in, counted from its `iat`. */
export const ID_TOKEN_MAX_AGE_SECONDS = 10 * 60;
const JWKS_MIN_TTL_MS = 5 * 60 * 1000;
const JWKS_MAX_TTL_MS = 24 * 60 * 60 * 1000;
/** An unknown `kid` refetches the key set at most this often. */
const JWKS_REFETCH_INTERVAL_MS = 60 * 1000;
const JWKS_FETCH_TIMEOUT_MS = 5000;

export class IdTokenError extends Error {
	public constructor(
		message: string,
		public readonly code = "invalid_id_token",
		public readonly status: 401 | 503 = 401,
	) {
		super(message);
		this.name = "IdTokenError";
	}
}

interface JwksEntry {
	keys: Map<string, KeyObject>;
	fetchedAt: number;
	expiresAt: number;
}

const jwksCache = new Map<string, JwksEntry>();
const jwksLoads = new Map<string, Promise<JwksEntry>>();

/** Forget every cached key set. For tests. */
export function clearJwksCache(): void {
	jwksCache.clear();
	jwksLoads.clear();
}

/** How long a key set may be cached: its max-age, within a floor and a cap. */
export function jwksCacheTtlMs(cacheControl: string | null): number {
	const match = /(?:^|,)\s*max-age\s*=\s*(\d+)/i.exec(cacheControl ?? "");
	const maxAge = match ? Number(match[1]) * 1000 : 0;
	return Math.min(JWKS_MAX_TTL_MS, Math.max(JWKS_MIN_TTL_MS, maxAge));
}

function unavailable(): IdTokenError {
	return new IdTokenError(
		"The provider's signing keys could not be loaded. Please try again.",
		"provider_unavailable",
		503,
	);
}

async function loadJwks(
	url: string,
	fetchFn: typeof fetch,
	now: number,
): Promise<JwksEntry> {
	let response: Response;
	try {
		response = await fetchFn(url, {
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
		});
	} catch {
		throw unavailable();
	}
	if (!response.ok) {
		throw unavailable();
	}
	const body = (await response.json().catch(() => null)) as {
		keys?: unknown;
	} | null;
	if (!body || !Array.isArray(body.keys)) {
		throw unavailable();
	}
	const keys = new Map<string, KeyObject>();
	for (const jwk of body.keys as (JsonWebKey & { kid?: unknown })[]) {
		if (
			jwk?.kty !== "RSA" ||
			typeof jwk.kid !== "string" ||
			(jwk.alg !== undefined && jwk.alg !== "RS256") ||
			(jwk.use !== undefined && jwk.use !== "sig")
		) {
			continue;
		}
		try {
			keys.set(jwk.kid, createPublicKey({ key: jwk, format: "jwk" }));
		} catch {
			// A key Node cannot import is never one we could verify with.
		}
	}
	return {
		keys,
		fetchedAt: now,
		expiresAt: now + jwksCacheTtlMs(response.headers.get("Cache-Control")),
	};
}

function refreshJwks(
	url: string,
	fetchFn: typeof fetch,
	now: number,
): Promise<JwksEntry> {
	const pending = jwksLoads.get(url);
	if (pending) {
		return pending;
	}
	const load = loadJwks(url, fetchFn, now)
		.then((entry) => {
			jwksCache.set(url, entry);
			return entry;
		})
		.finally(() => jwksLoads.delete(url));
	jwksLoads.set(url, load);
	return load;
}

/**
 * The provider key with this `kid`. Keys are only used while their set is
 * fresh; a set that expired and cannot be reloaded fails closed.
 */
async function signingKey(
	url: string,
	kid: string,
	fetchFn: typeof fetch,
	now: number,
): Promise<KeyObject> {
	let entry = jwksCache.get(url);
	const fresh = entry !== undefined && entry.expiresAt > now;
	const known = fresh ? entry?.keys.get(kid) : undefined;
	if (known) {
		return known;
	}
	if (!entry || !fresh || now - entry.fetchedAt >= JWKS_REFETCH_INTERVAL_MS) {
		entry = await refreshJwks(url, fetchFn, now);
	}
	const key = entry.keys.get(kid);
	if (!key) {
		throw new IdTokenError("The ID token was signed with an unknown key");
	}
	return key;
}

function decodeSegment(segment: string): Record<string, unknown> {
	try {
		const value = JSON.parse(
			Buffer.from(segment, "base64url").toString(),
		) as unknown;
		if (value && typeof value === "object" && !Array.isArray(value)) {
			return value as Record<string, unknown>;
		}
	} catch {
		// Falls through to the error below.
	}
	throw new IdTokenError("The ID token is malformed");
}

export function sha256Hex(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function safeEqual(a: string, b: string): boolean {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	return left.length === right.length && timingSafeEqual(left, right);
}

function isTrue(value: unknown): boolean {
	return value === true || value === "true";
}

export interface VerifyIdTokenOptions {
	provider: IdTokenProvider;
	idToken: string;
	/** Accepted `aud` values. */
	audiences: readonly string[];
	/** Google only: accepted `azp` values. Empty skips the `azp` requirement. */
	authorizedParties?: readonly string[];
	/** The raw nonce the app generated for this sign-in, if any. */
	nonce?: string | null;
	requireNonce?: boolean;
	/**
	 * Oldest accepted `iat`, in seconds. Null skips the age check, for
	 * provider notifications that are delivered and retried later.
	 */
	maxAgeSeconds?: number | null;
	/** Whether `exp` must be present. Notifications may leave it out. */
	requireExpiry?: boolean;
	/** Whether `sub` must be present. Notifications carry it in `events`. */
	requireSubject?: boolean;
	fetch: typeof fetch;
	/** Replaces the provider's JWKS URL, for the local emulator. */
	jwksUrl?: string;
	/** Milliseconds since the epoch. */
	now?: number;
}

export interface VerifiedIdToken {
	claims: Record<string, unknown>;
	sub: string;
	/** The client ID the token was issued to. */
	audience: string;
	/** `exp` in seconds, or null when the token has none. */
	expiresAt: number | null;
}

function checkNonce(
	provider: IdTokenProvider,
	claims: Record<string, unknown>,
	nonce: string | null | undefined,
	requireNonce: boolean,
): void {
	const claim = typeof claims.nonce === "string" ? claims.nonce : null;
	if (nonce) {
		const hashed = sha256Hex(nonce);
		// Apple embeds the SHA-256 of the raw nonce; Google embeds whatever the
		// app passed, which Supabase-style clients hash first.
		const matches =
			claim !== null &&
			(safeEqual(claim, hashed) ||
				(provider === "google" && safeEqual(claim, nonce)));
		if (!matches) {
			throw new IdTokenError(
				"The ID token was issued for another sign-in attempt",
				"nonce_mismatch",
			);
		}
		return;
	}
	if (requireNonce) {
		throw new IdTokenError(
			"A nonce is required to sign in with this provider",
			"nonce_required",
		);
	}
	// Google's iOS SDK may embed a nonce of its own, so without a configured
	// requirement Google tokens skip the check. Apple is strict.
	if (provider === "apple" && claim !== null) {
		throw new IdTokenError(
			"The ID token carries a nonce, but none was sent",
			"nonce_mismatch",
		);
	}
}

/**
 * Verify a provider ID token: RS256 signature against the provider's JWKS,
 * exact issuer, audience, Google's authorized party, expiry, issue time and
 * nonce. Throws an IdTokenError; never returns unverified claims.
 */
export async function verifyIdToken(
	options: VerifyIdTokenOptions,
): Promise<VerifiedIdToken> {
	const now = options.now ?? Date.now();
	const nowSeconds = Math.floor(now / 1000);
	const parts = options.idToken.split(".");
	if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
		throw new IdTokenError("The ID token is malformed");
	}
	const [encodedHeader, encodedPayload, signature] = parts;
	const header = decodeSegment(encodedHeader);
	if (header.alg !== "RS256") {
		throw new IdTokenError("The ID token uses an unsupported algorithm");
	}
	if (typeof header.kid !== "string" || header.crit !== undefined) {
		throw new IdTokenError("The ID token header is invalid");
	}
	const key = await signingKey(
		options.jwksUrl ?? PROVIDER_JWKS_URLS[options.provider],
		header.kid,
		options.fetch,
		now,
	);
	const valid = verify(
		"RSA-SHA256",
		Buffer.from(`${encodedHeader}.${encodedPayload}`),
		key,
		Buffer.from(signature, "base64url"),
	);
	if (!valid) {
		throw new IdTokenError("The ID token signature is invalid");
	}
	const claims = decodeSegment(encodedPayload);

	if (
		typeof claims.iss !== "string" ||
		!ISSUERS[options.provider].includes(claims.iss)
	) {
		throw new IdTokenError("The ID token has an unexpected issuer");
	}
	const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
	if (
		audiences.length === 0 ||
		!audiences.every(
			(aud) => typeof aud === "string" && options.audiences.includes(aud),
		)
	) {
		throw new IdTokenError(
			"The ID token was issued for another app",
			"invalid_audience",
		);
	}
	const audience = audiences[0] as string;
	if (options.provider === "google") {
		const parties = options.authorizedParties ?? [];
		const azp = claims.azp;
		if (azp !== undefined || parties.length > 0) {
			if (
				typeof azp !== "string" ||
				!(parties.includes(azp) || options.audiences.includes(azp))
			) {
				throw new IdTokenError(
					"The ID token was issued to another client",
					"invalid_audience",
				);
			}
		}
	}

	const skew = ID_TOKEN_CLOCK_SKEW_SECONDS;
	const exp = claims.exp;
	if (exp !== undefined || options.requireExpiry !== false) {
		if (typeof exp !== "number" || !Number.isFinite(exp)) {
			throw new IdTokenError("The ID token has no expiry");
		}
		if (exp + skew <= nowSeconds) {
			throw new IdTokenError("The ID token has expired", "id_token_expired");
		}
	}
	const iat = claims.iat;
	if (
		typeof iat !== "number" ||
		!Number.isFinite(iat) ||
		iat > nowSeconds + skew
	) {
		throw new IdTokenError("The ID token has an invalid issue time");
	}
	const maxAge =
		options.maxAgeSeconds === undefined
			? ID_TOKEN_MAX_AGE_SECONDS
			: options.maxAgeSeconds;
	if (maxAge !== null && nowSeconds - iat > maxAge) {
		throw new IdTokenError("The ID token is too old", "id_token_expired");
	}
	if (
		claims.nbf !== undefined &&
		(typeof claims.nbf !== "number" || claims.nbf > nowSeconds + skew)
	) {
		throw new IdTokenError("The ID token is not valid yet");
	}
	const sub = typeof claims.sub === "string" ? claims.sub : "";
	if (sub.length === 0 && options.requireSubject !== false) {
		throw new IdTokenError("The ID token has no subject");
	}

	checkNonce(
		options.provider,
		claims,
		options.nonce,
		options.requireNonce ?? false,
	);

	return {
		claims,
		sub,
		audience,
		expiresAt: typeof exp === "number" ? exp : null,
	};
}

const APPLE_PRIVATE_RELAY_DOMAIN = "@privaterelay.appleid.com";

/** Longest name accepted from a native client. */
export const NATIVE_NAME_MAX_LENGTH = 100;

/**
 * A display name supplied by the app, e.g. from Apple's one-time credential.
 * It is not signed by the provider, so it is cleaned up and bounded.
 */
export function sanitizeClientName(value: unknown): string | null {
	if (typeof value !== "string") {
		return null;
	}
	const cleaned = value
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	const name = Array.from(cleaned)
		.slice(0, NATIVE_NAME_MAX_LENGTH)
		.join("")
		.trim();
	return name || null;
}

export interface IdTokenProfile extends OAuthProfile {
	/** Whether the email may be trusted for a new account. */
	emailVerifiedForSignUp: boolean;
}

/**
 * The profile of a verified ID token.
 *
 * Apple's `email_verified` may be the string "true", and private relay
 * addresses are verified by Apple. Google's address is trusted for linking
 * to an existing account only when Google is authoritative for it: a
 * gmail.com or googlemail.com address, or a Workspace account (`hd`). Other verified Google
 * addresses can still create a new, verified account.
 */
export function idTokenProfile(
	provider: IdTokenProvider,
	claims: Record<string, unknown>,
	name: string | null,
): IdTokenProfile {
	const email =
		typeof claims.email === "string" && claims.email.length > 0
			? claims.email
			: null;
	const lowerEmail = email?.toLowerCase() ?? "";
	if (provider === "apple") {
		const verified =
			email !== null &&
			(isTrue(claims.email_verified) ||
				(isTrue(claims.is_private_email) &&
					lowerEmail.endsWith(APPLE_PRIVATE_RELAY_DOMAIN)));
		return {
			providerUserId: String(claims.sub),
			email,
			emailVerified: verified,
			emailVerifiedForSignUp: verified,
			name,
			image: null,
		};
	}
	const verified = email !== null && isTrue(claims.email_verified);
	const authoritative =
		lowerEmail.endsWith("@gmail.com") ||
		lowerEmail.endsWith("@googlemail.com") ||
		(typeof claims.hd === "string" && claims.hd.length > 0);
	return {
		providerUserId: String(claims.sub),
		email,
		emailVerified: verified && authoritative,
		emailVerifiedForSignUp: verified,
		name:
			name ??
			(typeof claims.name === "string"
				? sanitizeClientName(claims.name)
				: null),
		image:
			typeof claims.picture === "string" &&
			claims.picture.startsWith("https://")
				? claims.picture
				: null,
	};
}
