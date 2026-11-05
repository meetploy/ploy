import { generateKeyPairSync, verify } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
	OAUTH_PROVIDERS,
	OAuthError,
	createAppleClientSecret,
	tokensFromResponse,
} from "./oauth.js";

describe("createAppleClientSecret", () => {
	it("signs an ES256 JWT Apple can verify", () => {
		const { privateKey, publicKey } = generateKeyPairSync("ec", {
			namedCurve: "P-256",
		});
		const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
		const token = createAppleClientSecret(
			{
				clientId: "com.example.web",
				clientSecret: pem,
				teamId: "TEAM123",
				keyId: "KEY123",
			},
			1_700_000_000,
		);
		const [header, payload, signature] = token.split(".");
		expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
			alg: "ES256",
			kid: "KEY123",
		});
		expect(JSON.parse(Buffer.from(payload, "base64url").toString())).toEqual({
			iss: "TEAM123",
			iat: 1_700_000_000,
			exp: 1_700_000_300,
			aud: "https://appleid.apple.com",
			sub: "com.example.web",
		});
		expect(
			verify(
				"sha256",
				Buffer.from(`${header}.${payload}`),
				{
					key: publicKey,
					dsaEncoding: "ieee-p1363",
				},
				Buffer.from(signature, "base64url"),
			),
		).toBe(true);
	});
});

describe("github provider", () => {
	it("uses the primary verified email", async () => {
		const fetchMock = vi.fn<typeof fetch>((input) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url.endsWith("/access_token")) {
				return Promise.resolve(Response.json({ access_token: "gho_x" }));
			}
			if (url.endsWith("/user")) {
				return Promise.resolve(
					Response.json({
						id: 42,
						login: "octo",
						name: null,
						avatar_url: "https://avatars/42",
					}),
				);
			}
			return Promise.resolve(
				Response.json([
					{ email: "old@example.com", primary: false, verified: true },
					{ email: "main@example.com", primary: true, verified: true },
				]),
			);
		});
		const { profile, tokens } = await OAUTH_PROVIDERS.github.exchange({
			credentials: { clientId: "id", clientSecret: "secret" },
			redirectUri: "https://app/cb",
			code: "code",
			codeVerifier: "verifier",
			fetch: fetchMock,
		});
		expect(profile).toEqual({
			providerUserId: "42",
			email: "main@example.com",
			emailVerified: true,
			name: "octo",
			image: "https://avatars/42",
		});
		expect(tokens).toEqual({
			accessToken: "gho_x",
			refreshToken: null,
			expiresAt: null,
			scopes: ["read:user", "user:email"],
		});
	});

	it("requests the identity scopes plus deduplicated custom scopes", () => {
		const url = OAUTH_PROVIDERS.github.authorizationUrl({
			credentials: {
				clientId: "id",
				clientSecret: "secret",
				scopes: ["repo", "user:email", "repo"],
			},
			redirectUri: "https://app/cb",
			state: "state",
			codeVerifier: "verifier",
		});
		expect(url.searchParams.get("scope")).toBe("read:user user:email repo");
	});
});

describe("custom scopes", () => {
	const options = {
		redirectUri: "https://app/cb",
		state: "state",
		codeVerifier: "verifier",
	};

	it("asks Google for offline access only when extra scopes are configured", () => {
		const plain = OAUTH_PROVIDERS.google.authorizationUrl({
			...options,
			credentials: { clientId: "id", clientSecret: "secret" },
		});
		expect(plain.searchParams.get("scope")).toBe("openid email profile");
		expect(plain.searchParams.has("access_type")).toBe(false);

		const scoped = OAUTH_PROVIDERS.google.authorizationUrl({
			...options,
			credentials: {
				clientId: "id",
				clientSecret: "secret",
				scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
			},
		});
		expect(scoped.searchParams.get("scope")).toBe(
			"openid email profile https://www.googleapis.com/auth/calendar.readonly",
		);
		expect(scoped.searchParams.get("access_type")).toBe("offline");
		expect(scoped.searchParams.get("include_granted_scopes")).toBe("true");
	});

	it("ignores custom scopes for Apple", () => {
		const url = OAUTH_PROVIDERS.apple.authorizationUrl({
			...options,
			credentials: { clientId: "id", clientSecret: "key", scopes: ["repo"] },
		});
		expect(url.searchParams.get("scope")).toBe("name email");
	});
});

describe("tokensFromResponse", () => {
	it("reads expiry and comma- or space-separated granted scopes", () => {
		expect(
			tokensFromResponse(
				{
					access_token: "at",
					refresh_token: "rt",
					expires_in: 3600,
					scope: "repo,read:user",
				},
				{ refreshToken: null, scopes: [] },
				Date.UTC(2026, 0, 1),
			),
		).toEqual({
			accessToken: "at",
			refreshToken: "rt",
			expiresAt: "2026-01-01T01:00:00.000Z",
			scopes: ["repo", "read:user"],
		});
	});

	it("keeps the previous refresh token and scopes when they are omitted", () => {
		expect(
			tokensFromResponse(
				{ access_token: "at" },
				{ refreshToken: "old", scopes: ["repo"] },
			),
		).toMatchObject({ refreshToken: "old", scopes: ["repo"], expiresAt: null });
		expect(tokensFromResponse({}, { refreshToken: null, scopes: [] })).toBe(
			null,
		);
	});
});

describe("refresh", () => {
	it("trades the refresh token at the provider's token endpoint", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(
				Response.json({ access_token: "new", expires_in: 60, scope: "repo" }),
			),
		);
		const tokens = await OAUTH_PROVIDERS.github.refresh({
			credentials: { clientId: "id", clientSecret: "secret" },
			refreshToken: "rt",
			scopes: [],
			fetch: fetchMock,
		});
		expect(tokens).toMatchObject({
			accessToken: "new",
			refreshToken: "rt",
			scopes: ["repo"],
		});
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe("https://github.com/login/oauth/access_token");
		expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual(
			{
				grant_type: "refresh_token",
				refresh_token: "rt",
				client_id: "id",
				client_secret: "secret",
			},
		);
	});

	it("fails with an OAuthError when the grant was revoked", async () => {
		await expect(
			OAUTH_PROVIDERS.google.refresh({
				credentials: { clientId: "id", clientSecret: "secret" },
				refreshToken: "revoked",
				scopes: [],
				fetch: () =>
					Promise.resolve(
						Response.json({ error: "invalid_grant" }, { status: 400 }),
					),
			}),
		).rejects.toBeInstanceOf(OAuthError);
	});
});
it("requests fresh Google consent so an existing grant can issue a refresh token", () => {
	const url = OAUTH_PROVIDERS.google.authorizationUrl({
		credentials: {
			clientId: "id",
			clientSecret: "secret",
			scopes: ["calendar"],
		},
		redirectUri: "https://app/callback",
		state: "state",
		codeVerifier: "verifier",
	});
	expect(url.searchParams.get("prompt")?.split(" ")).toContain("consent");
});
it("does not treat an immediately expired token as non-expiring", () => {
	const tokens = tokensFromResponse(
		{ access_token: "expired", expires_in: 0 },
		{ refreshToken: null, scopes: [] },
		Date.UTC(2026, 0, 1),
	);
	expect(tokens?.expiresAt).toBe("2026-01-01T00:00:00.000Z");
});
