import { createHash, createPrivateKey, sign } from "node:crypto";

import { mergeAuthScopes, parseAuthScopes } from "@meetploy/shared";

import type { AuthProviderId, OAuthCredentials } from "./types.js";

export interface OAuthProfile {
	providerUserId: string;
	email: string | null;
	emailVerified: boolean;
	name: string | null;
	image: string | null;
	/**
	 * Whether the email may be trusted when a new account is created from
	 * this profile. Defaults to `emailVerified`, which alone decides linking
	 * to an existing account.
	 */
	emailVerifiedForSignUp?: boolean;
}

/** The provider's tokens for calling its API on the user's behalf. */
export interface OAuthTokens {
	accessToken: string;
	refreshToken: string | null;
	/** ISO 8601 expiry of the access token; null when it does not expire. */
	expiresAt: string | null;
	/** Scopes the user granted. */
	scopes: string[];
}

export interface OAuthExchangeResult {
	profile: OAuthProfile;
	/** Null when the provider returned no access token. */
	tokens: OAuthTokens | null;
}

export interface RefreshOptions {
	credentials: OAuthCredentials;
	refreshToken: string;
	/** Scopes of the current token, kept when the response omits them. */
	scopes: string[];
	fetch: typeof fetch;
}

export interface AuthorizationUrlOptions {
	credentials: OAuthCredentials;
	redirectUri: string;
	state: string;
	codeVerifier: string;
}

export interface ExchangeOptions {
	credentials: OAuthCredentials;
	redirectUri: string;
	code: string;
	codeVerifier: string;
	/** Apple posts a one-time `user` JSON blob with the name on first consent. */
	user?: string | null;
	fetch: typeof fetch;
}

export interface OAuthProvider {
	id: AuthProviderId;
	name: string;
	authorizationUrl: (options: AuthorizationUrlOptions) => URL;
	exchange: (options: ExchangeOptions) => Promise<OAuthExchangeResult>;
	/** Trades a refresh token for a new access token. */
	refresh: (options: RefreshOptions) => Promise<OAuthTokens>;
}

export class OAuthError extends Error {
	public constructor(
		message: string,
		public readonly code = "oauth_failed",
	) {
		super(message);
		this.name = "OAuthError";
	}
}

function codeChallenge(verifier: string): string {
	return createHash("sha256").update(verifier).digest("base64url");
}

export function decodeJwtClaims(token: string): Record<string, unknown> {
	const [, payload] = token.split(".");
	if (!payload) {
		throw new OAuthError("Provider returned a malformed ID token");
	}
	try {
		return JSON.parse(Buffer.from(payload, "base64url").toString()) as Record<
			string,
			unknown
		>;
	} catch {
		throw new OAuthError("Provider returned a malformed ID token");
	}
}

function audienceMatches(aud: unknown, clientId: string): boolean {
	return Array.isArray(aud) ? aud.includes(clientId) : aud === clientId;
}

function stringOrNull(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

async function postForm(
	fetchFn: typeof fetch,
	url: string,
	body: Record<string, string>,
): Promise<Record<string, unknown>> {
	const response = await fetchFn(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
		},
		body: new URLSearchParams(body).toString(),
	});
	const data = (await response.json().catch(() => ({}))) as Record<
		string,
		unknown
	>;
	if (!response.ok || typeof data.error === "string") {
		throw new OAuthError(
			`Token exchange failed: ${String(data.error_description ?? data.error ?? response.status)}`,
		);
	}
	return data;
}

/**
 * Reads the tokens from a token endpoint response. Refresh responses may
 * leave out the refresh token or the scopes, which then stay unchanged.
 */
export function tokensFromResponse(
	data: Record<string, unknown>,
	fallback: { refreshToken: string | null; scopes: string[] },
	now: number = Date.now(),
): OAuthTokens | null {
	const accessToken = stringOrNull(data.access_token);
	if (!accessToken) {
		return null;
	}
	const expiresIn =
		data.expires_in === undefined ? null : Number(data.expires_in);
	if (
		expiresIn !== null &&
		(!Number.isFinite(expiresIn) ||
			expiresIn < 0 ||
			!Number.isFinite(new Date(now + expiresIn * 1000).getTime()))
	) {
		throw new OAuthError("Provider returned an invalid token expiry");
	}
	return {
		accessToken,
		refreshToken: stringOrNull(data.refresh_token) ?? fallback.refreshToken,
		expiresAt:
			expiresIn !== null
				? new Date(now + expiresIn * 1000).toISOString()
				: null,
		scopes:
			typeof data.scope === "string"
				? parseAuthScopes(data.scope)
				: fallback.scopes,
	};
}

function requestedScopes(
	provider: AuthProviderId,
	credentials: OAuthCredentials,
): string[] {
	return mergeAuthScopes(provider, credentials.scopes);
}

function grantedTokens(
	provider: AuthProviderId,
	data: Record<string, unknown>,
	credentials: OAuthCredentials,
): OAuthTokens | null {
	return tokensFromResponse(data, {
		refreshToken: null,
		scopes: requestedScopes(provider, credentials),
	});
}

function refreshWith(
	tokenUrl: string,
	clientSecret: (credentials: OAuthCredentials) => string,
): OAuthProvider["refresh"] {
	return async ({ credentials, refreshToken, scopes, fetch }) => {
		const data = await postForm(fetch, tokenUrl, {
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			client_id: credentials.clientId,
			client_secret: clientSecret(credentials),
		});
		const tokens = tokensFromResponse(data, { refreshToken, scopes });
		if (!tokens) {
			throw new OAuthError("Provider did not return an access token");
		}
		return tokens;
	};
}

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

const google: OAuthProvider = {
	id: "google",
	name: "Google",
	authorizationUrl({ credentials, redirectUri, state, codeVerifier }) {
		const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
		url.searchParams.set("client_id", credentials.clientId);
		url.searchParams.set("redirect_uri", redirectUri);
		url.searchParams.set("response_type", "code");
		url.searchParams.set(
			"scope",
			requestedScopes("google", credentials).join(" "),
		);
		url.searchParams.set("state", state);
		url.searchParams.set("code_challenge", codeChallenge(codeVerifier));
		url.searchParams.set("code_challenge_method", "S256");
		url.searchParams.set("prompt", "select_account");
		// API access outlives the one-hour access token only with a refresh token.
		if (credentials.scopes?.length) {
			url.searchParams.set("access_type", "offline");
			// Existing grants do not issue another refresh token without consent.
			url.searchParams.set("prompt", "consent select_account");
			url.searchParams.set("include_granted_scopes", "true");
		}
		return url;
	},
	refresh: refreshWith(GOOGLE_TOKEN_URL, (c) => c.clientSecret),
	async exchange({ credentials, redirectUri, code, codeVerifier, fetch }) {
		const tokens = await postForm(fetch, GOOGLE_TOKEN_URL, {
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri,
			client_id: credentials.clientId,
			client_secret: credentials.clientSecret,
			code_verifier: codeVerifier,
		});
		if (typeof tokens.id_token !== "string") {
			throw new OAuthError("Google did not return an ID token");
		}
		// The ID token comes straight from Google's token endpoint over TLS, so
		// per OIDC Core 3.1.3.7 its claims can be trusted without re-verifying
		// the signature; issuer and audience are still checked.
		const claims = decodeJwtClaims(tokens.id_token);
		if (
			claims.iss !== "https://accounts.google.com" &&
			claims.iss !== "accounts.google.com"
		) {
			throw new OAuthError("Google ID token has an unexpected issuer");
		}
		if (!audienceMatches(claims.aud, credentials.clientId)) {
			throw new OAuthError("Google ID token was issued for another client");
		}
		const sub = stringOrNull(claims.sub);
		if (!sub) {
			throw new OAuthError("Google ID token has no subject");
		}
		return {
			profile: {
				providerUserId: sub,
				email: stringOrNull(claims.email),
				emailVerified: claims.email_verified === true,
				name: stringOrNull(claims.name),
				image: stringOrNull(claims.picture),
			},
			tokens: grantedTokens("google", tokens, credentials),
		};
	},
};

const GITHUB_HEADERS = {
	Accept: "application/vnd.github+json",
	"User-Agent": "Ploy-Auth",
	"X-GitHub-Api-Version": "2022-11-28",
};

const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";

const github: OAuthProvider = {
	id: "github",
	name: "GitHub",
	authorizationUrl({ credentials, redirectUri, state, codeVerifier }) {
		const url = new URL("https://github.com/login/oauth/authorize");
		url.searchParams.set("client_id", credentials.clientId);
		url.searchParams.set("redirect_uri", redirectUri);
		url.searchParams.set(
			"scope",
			requestedScopes("github", credentials).join(" "),
		);
		url.searchParams.set("state", state);
		url.searchParams.set("code_challenge", codeChallenge(codeVerifier));
		url.searchParams.set("code_challenge_method", "S256");
		url.searchParams.set("allow_signup", "true");
		return url;
	},
	// Only GitHub Apps with expiring user tokens issue refresh tokens.
	refresh: refreshWith(GITHUB_TOKEN_URL, (c) => c.clientSecret),
	async exchange({ credentials, redirectUri, code, codeVerifier, fetch }) {
		const tokens = await postForm(fetch, GITHUB_TOKEN_URL, {
			client_id: credentials.clientId,
			client_secret: credentials.clientSecret,
			code,
			redirect_uri: redirectUri,
			code_verifier: codeVerifier,
		});
		if (typeof tokens.access_token !== "string") {
			throw new OAuthError("GitHub did not return an access token");
		}
		const headers = {
			...GITHUB_HEADERS,
			Authorization: `Bearer ${tokens.access_token}`,
		};
		const [userResponse, emailsResponse] = await Promise.all([
			fetch("https://api.github.com/user", { headers }),
			fetch("https://api.github.com/user/emails", { headers }),
		]);
		if (!userResponse.ok) {
			throw new OAuthError("Failed to load the GitHub profile");
		}
		const user = (await userResponse.json()) as {
			id: number;
			login: string;
			name: string | null;
			avatar_url: string | null;
		};
		const emails = emailsResponse.ok
			? ((await emailsResponse.json()) as {
					email: string;
					primary: boolean;
					verified: boolean;
				}[])
			: [];
		const verified =
			emails.find((e) => e.primary && e.verified) ??
			emails.find((e) => e.verified);
		return {
			profile: {
				providerUserId: String(user.id),
				email: verified?.email ?? null,
				emailVerified: Boolean(verified),
				name: user.name ?? user.login,
				image: user.avatar_url,
			},
			tokens: grantedTokens("github", tokens, credentials),
		};
	},
};

/**
 * Apple's client secret is a short-lived ES256 JWT signed with the Sign in
 * with Apple private key.
 */
export function createAppleClientSecret(
	credentials: OAuthCredentials,
	now: number = Math.floor(Date.now() / 1000),
	clientId: string = credentials.clientId,
): string {
	if (!credentials.teamId || !credentials.keyId) {
		throw new OAuthError(
			"Apple sign-in needs a team ID and key ID",
			"provider_misconfigured",
		);
	}
	const pem = credentials.clientSecret.includes("BEGIN")
		? credentials.clientSecret.replace(/\\n/g, "\n")
		: `-----BEGIN PRIVATE KEY-----\n${credentials.clientSecret.trim()}\n-----END PRIVATE KEY-----`;
	const encode = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const data = `${encode({ alg: "ES256", kid: credentials.keyId })}.${encode({
		iss: credentials.teamId,
		iat: now,
		exp: now + 5 * 60,
		aud: "https://appleid.apple.com",
		sub: clientId,
	})}`;
	const signature = sign("sha256", Buffer.from(data), {
		key: createPrivateKey(pem),
		dsaEncoding: "ieee-p1363",
	});
	return `${data}.${signature.toString("base64url")}`;
}

function appleName(user: string | null | undefined): string | null {
	if (!user) {
		return null;
	}
	try {
		const parsed = JSON.parse(user) as {
			name?: { firstName?: string; lastName?: string };
		};
		const name = [parsed.name?.firstName, parsed.name?.lastName]
			.filter(Boolean)
			.join(" ");
		return name || null;
	} catch {
		return null;
	}
}

const APPLE_TOKEN_URL = "https://appleid.apple.com/auth/token";

const apple: OAuthProvider = {
	id: "apple",
	name: "Apple",
	authorizationUrl({ credentials, redirectUri, state }) {
		const url = new URL("https://appleid.apple.com/auth/authorize");
		url.searchParams.set("client_id", credentials.clientId);
		url.searchParams.set("redirect_uri", redirectUri);
		url.searchParams.set("response_type", "code");
		url.searchParams.set(
			"scope",
			requestedScopes("apple", credentials).join(" "),
		);
		url.searchParams.set("response_mode", "form_post");
		url.searchParams.set("state", state);
		return url;
	},
	refresh: refreshWith(APPLE_TOKEN_URL, (c) => createAppleClientSecret(c)),
	async exchange({ credentials, redirectUri, code, user, fetch }) {
		const tokens = await postForm(fetch, APPLE_TOKEN_URL, {
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri,
			client_id: credentials.clientId,
			client_secret: createAppleClientSecret(credentials),
		});
		if (typeof tokens.id_token !== "string") {
			throw new OAuthError("Apple did not return an ID token");
		}
		const claims = decodeJwtClaims(tokens.id_token);
		if (claims.iss !== "https://appleid.apple.com") {
			throw new OAuthError("Apple ID token has an unexpected issuer");
		}
		if (!audienceMatches(claims.aud, credentials.clientId)) {
			throw new OAuthError("Apple ID token was issued for another client");
		}
		const sub = stringOrNull(claims.sub);
		if (!sub) {
			throw new OAuthError("Apple ID token has no subject");
		}
		return {
			profile: {
				providerUserId: sub,
				email: stringOrNull(claims.email),
				emailVerified:
					claims.email_verified === true || claims.email_verified === "true",
				name: appleName(user),
				image: null,
			},
			tokens: grantedTokens("apple", tokens, credentials),
		};
	},
};

/**
 * Trade the authorization code a native Sign in with Apple returned for
 * Apple's tokens. `clientId` is the app's bundle ID, the audience of the
 * code. Returns the refresh token Apple needs to revoke the user's consent.
 */
export async function exchangeNativeAppleCode(options: {
	credentials: OAuthCredentials;
	clientId: string;
	code: string;
	/** The verified subject; tokens for another user are refused. */
	sub: string;
	fetch: typeof fetch;
}): Promise<OAuthTokens | null> {
	const data = await postForm(options.fetch, APPLE_TOKEN_URL, {
		grant_type: "authorization_code",
		code: options.code,
		client_id: options.clientId,
		client_secret: createAppleClientSecret(
			options.credentials,
			undefined,
			options.clientId,
		),
	});
	if (typeof data.id_token !== "string") {
		throw new OAuthError("Apple did not return an ID token");
	}
	// Straight from Apple's token endpoint over TLS, like the web flow.
	const claims = decodeJwtClaims(data.id_token);
	if (
		claims.iss !== "https://appleid.apple.com" ||
		!audienceMatches(claims.aud, options.clientId) ||
		claims.sub !== options.sub
	) {
		throw new OAuthError("Apple returned tokens for another user");
	}
	return grantedTokens("apple", data, options.credentials);
}

/**
 * Revoke a user's grant at the provider, e.g. when the account is deleted.
 * Apple requires apps to do this for Sign in with Apple accounts.
 */
export async function revokeProviderToken(options: {
	provider: AuthProviderId;
	credentials: OAuthCredentials;
	/** The client ID the token was issued to. */
	clientId: string;
	token: string;
	tokenType: "refresh_token" | "access_token";
	fetch: typeof fetch;
}): Promise<void> {
	if (options.provider === "apple") {
		const response = await options.fetch(
			"https://appleid.apple.com/auth/revoke",
			{
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					client_id: options.clientId,
					client_secret: createAppleClientSecret(
						options.credentials,
						undefined,
						options.clientId,
					),
					token: options.token,
					token_type_hint: options.tokenType,
				}).toString(),
			},
		);
		if (!response.ok) {
			throw new OAuthError(`Apple revocation failed with ${response.status}`);
		}
		return;
	}
	if (options.provider === "google") {
		const response = await options.fetch(
			"https://oauth2.googleapis.com/revoke",
			{
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ token: options.token }).toString(),
			},
		);
		// An already revoked or expired token answers 400 invalid_token.
		if (!response.ok && response.status !== 400) {
			throw new OAuthError(`Google revocation failed with ${response.status}`);
		}
	}
}

export const OAUTH_PROVIDERS: Record<AuthProviderId, OAuthProvider> = {
	google,
	apple,
	github,
};
