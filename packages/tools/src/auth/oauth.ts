import { createHash, createPrivateKey, sign } from "node:crypto";

import type { AuthProviderId, OAuthCredentials } from "./types.js";

export interface OAuthProfile {
	providerUserId: string;
	email: string | null;
	emailVerified: boolean;
	name: string | null;
	image: string | null;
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
	exchange: (options: ExchangeOptions) => Promise<OAuthProfile>;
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

const google: OAuthProvider = {
	id: "google",
	name: "Google",
	authorizationUrl({ credentials, redirectUri, state, codeVerifier }) {
		const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
		url.searchParams.set("client_id", credentials.clientId);
		url.searchParams.set("redirect_uri", redirectUri);
		url.searchParams.set("response_type", "code");
		url.searchParams.set("scope", "openid email profile");
		url.searchParams.set("state", state);
		url.searchParams.set("code_challenge", codeChallenge(codeVerifier));
		url.searchParams.set("code_challenge_method", "S256");
		url.searchParams.set("prompt", "select_account");
		return url;
	},
	async exchange({ credentials, redirectUri, code, codeVerifier, fetch }) {
		const tokens = await postForm(
			fetch,
			"https://oauth2.googleapis.com/token",
			{
				grant_type: "authorization_code",
				code,
				redirect_uri: redirectUri,
				client_id: credentials.clientId,
				client_secret: credentials.clientSecret,
				code_verifier: codeVerifier,
			},
		);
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
			providerUserId: sub,
			email: stringOrNull(claims.email),
			emailVerified: claims.email_verified === true,
			name: stringOrNull(claims.name),
			image: stringOrNull(claims.picture),
		};
	},
};

const GITHUB_HEADERS = {
	Accept: "application/vnd.github+json",
	"User-Agent": "Ploy-Auth",
	"X-GitHub-Api-Version": "2022-11-28",
};

const github: OAuthProvider = {
	id: "github",
	name: "GitHub",
	authorizationUrl({ credentials, redirectUri, state, codeVerifier }) {
		const url = new URL("https://github.com/login/oauth/authorize");
		url.searchParams.set("client_id", credentials.clientId);
		url.searchParams.set("redirect_uri", redirectUri);
		url.searchParams.set("scope", "read:user user:email");
		url.searchParams.set("state", state);
		url.searchParams.set("code_challenge", codeChallenge(codeVerifier));
		url.searchParams.set("code_challenge_method", "S256");
		url.searchParams.set("allow_signup", "true");
		return url;
	},
	async exchange({ credentials, redirectUri, code, codeVerifier, fetch }) {
		const tokens = await postForm(
			fetch,
			"https://github.com/login/oauth/access_token",
			{
				client_id: credentials.clientId,
				client_secret: credentials.clientSecret,
				code,
				redirect_uri: redirectUri,
				code_verifier: codeVerifier,
			},
		);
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
			providerUserId: String(user.id),
			email: verified?.email ?? null,
			emailVerified: Boolean(verified),
			name: user.name ?? user.login,
			image: user.avatar_url,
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
		sub: credentials.clientId,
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

const apple: OAuthProvider = {
	id: "apple",
	name: "Apple",
	authorizationUrl({ credentials, redirectUri, state }) {
		const url = new URL("https://appleid.apple.com/auth/authorize");
		url.searchParams.set("client_id", credentials.clientId);
		url.searchParams.set("redirect_uri", redirectUri);
		url.searchParams.set("response_type", "code");
		url.searchParams.set("scope", "name email");
		url.searchParams.set("response_mode", "form_post");
		url.searchParams.set("state", state);
		return url;
	},
	async exchange({ credentials, redirectUri, code, user, fetch }) {
		const tokens = await postForm(
			fetch,
			"https://appleid.apple.com/auth/token",
			{
				grant_type: "authorization_code",
				code,
				redirect_uri: redirectUri,
				client_id: credentials.clientId,
				client_secret: createAppleClientSecret(credentials),
			},
		);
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
			providerUserId: sub,
			email: stringOrNull(claims.email),
			emailVerified:
				claims.email_verified === true || claims.email_verified === "true",
			name: appleName(user),
			image: null,
		};
	},
};

export const OAUTH_PROVIDERS: Record<AuthProviderId, OAuthProvider> = {
	google,
	apple,
	github,
};
