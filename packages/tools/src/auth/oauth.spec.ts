import { generateKeyPairSync, verify } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { OAUTH_PROVIDERS, createAppleClientSecret } from "./oauth.js";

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
		const profile = await OAUTH_PROVIDERS.github.exchange({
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
	});
});
