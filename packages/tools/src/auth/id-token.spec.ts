import { createHmac } from "node:crypto";

import { beforeEach, describe, expect, it } from "vitest";

import {
	clearJwksCache,
	idTokenProfile,
	jwksCacheTtlMs,
	sanitizeClientName,
	sha256Hex,
	verifyIdToken,
	type VerifyIdTokenOptions,
} from "./id-token.js";
import { createTestIssuer, nowSeconds } from "./id-token.test-support.js";

const GOOGLE_WEB = "web.apps.googleusercontent.com";
const GOOGLE_IOS = "ios.apps.googleusercontent.com";
const APPLE_BUNDLE = "ai.example.app";

function googleClaims(overrides: Record<string, unknown> = {}) {
	const now = nowSeconds();
	return {
		iss: "https://accounts.google.com",
		aud: GOOGLE_WEB,
		azp: GOOGLE_IOS,
		sub: "google-sub",
		email: "ada@gmail.com",
		email_verified: true,
		iat: now,
		exp: now + 3600,
		...overrides,
	};
}

function appleClaims(overrides: Record<string, unknown> = {}) {
	const now = nowSeconds();
	return {
		iss: "https://appleid.apple.com",
		aud: APPLE_BUNDLE,
		sub: "apple-sub",
		email: "ada@example.com",
		email_verified: "true",
		iat: now,
		exp: now + 600,
		nonce: sha256Hex("raw-nonce"),
		...overrides,
	};
}

describe("verifyIdToken", () => {
	let issuer: ReturnType<typeof createTestIssuer>;

	beforeEach(() => {
		clearJwksCache();
		issuer = createTestIssuer();
	});

	function google(
		claims: Record<string, unknown>,
		options: Partial<VerifyIdTokenOptions> = {},
	) {
		return verifyIdToken({
			provider: "google",
			idToken: issuer.token(claims),
			audiences: [GOOGLE_WEB],
			authorizedParties: [GOOGLE_IOS],
			fetch: issuer.fetch,
			...options,
		});
	}

	function apple(
		claims: Record<string, unknown>,
		options: Partial<VerifyIdTokenOptions> = {},
	) {
		return verifyIdToken({
			provider: "apple",
			idToken: issuer.token(claims),
			audiences: ["ai.example.web", APPLE_BUNDLE],
			nonce: "raw-nonce",
			fetch: issuer.fetch,
			...options,
		});
	}

	it("accepts a valid Google token", async () => {
		const verified = await google(googleClaims());
		expect(verified.sub).toBe("google-sub");
		expect(verified.audience).toBe(GOOGLE_WEB);
	});

	it("accepts a valid Apple token with a hashed nonce", async () => {
		const verified = await apple(appleClaims());
		expect(verified.audience).toBe(APPLE_BUNDLE);
	});

	it("rejects a forged signature", async () => {
		const other = createTestIssuer(issuer.kid);
		await expect(
			verifyIdToken({
				provider: "google",
				idToken: other.token(googleClaims()),
				audiences: [GOOGLE_WEB],
				fetch: issuer.fetch,
			}),
		).rejects.toMatchObject({ message: "The ID token signature is invalid" });
	});

	it("rejects a tampered payload", async () => {
		const [header, , signature] = issuer.token(googleClaims()).split(".");
		const payload = Buffer.from(
			JSON.stringify(googleClaims({ sub: "victim" })),
		).toString("base64url");
		await expect(
			verifyIdToken({
				provider: "google",
				idToken: `${header}.${payload}.${signature}`,
				audiences: [GOOGLE_WEB],
				fetch: issuer.fetch,
			}),
		).rejects.toMatchObject({ code: "invalid_id_token" });
	});

	it("rejects alg none and HS256", async () => {
		const unsigned = `${Buffer.from(JSON.stringify({ alg: "none", kid: issuer.kid })).toString("base64url")}.${Buffer.from(JSON.stringify(googleClaims())).toString("base64url")}.x`;
		await expect(
			verifyIdToken({
				provider: "google",
				idToken: unsigned,
				audiences: [GOOGLE_WEB],
				fetch: issuer.fetch,
			}),
		).rejects.toMatchObject({
			message: "The ID token uses an unsupported algorithm",
		});
		const header = Buffer.from(
			JSON.stringify({ alg: "HS256", kid: issuer.kid }),
		).toString("base64url");
		const body = Buffer.from(JSON.stringify(googleClaims())).toString(
			"base64url",
		);
		const hmac = createHmac("sha256", "public-key")
			.update(`${header}.${body}`)
			.digest("base64url");
		await expect(
			verifyIdToken({
				provider: "google",
				idToken: `${header}.${body}.${hmac}`,
				audiences: [GOOGLE_WEB],
				fetch: issuer.fetch,
			}),
		).rejects.toMatchObject({
			message: "The ID token uses an unsupported algorithm",
		});
	});

	it("rejects expired tokens beyond the clock skew", async () => {
		const now = nowSeconds();
		await expect(
			google(googleClaims({ iat: now - 300, exp: now - 61 })),
		).rejects.toMatchObject({ code: "id_token_expired" });
		await expect(
			google(googleClaims({ iat: now - 300, exp: now - 30 })),
		).resolves.toBeTruthy();
	});

	it("rejects tokens issued in the future or too long ago", async () => {
		const now = nowSeconds();
		await expect(
			google(googleClaims({ iat: now + 120 })),
		).rejects.toMatchObject({
			message: "The ID token has an invalid issue time",
		});
		await expect(
			google(googleClaims({ iat: now - 601, exp: now + 3000 })),
		).rejects.toMatchObject({ code: "id_token_expired" });
	});

	it("rejects a wrong issuer", async () => {
		await expect(
			google(googleClaims({ iss: "https://accounts.google.com.evil" })),
		).rejects.toMatchObject({
			message: "The ID token has an unexpected issuer",
		});
		await expect(
			apple(appleClaims({ iss: "https://accounts.google.com" })),
		).rejects.toMatchObject({
			message: "The ID token has an unexpected issuer",
		});
	});

	it("rejects a wrong audience", async () => {
		await expect(
			google(googleClaims({ aud: "other.apps.googleusercontent.com" })),
		).rejects.toMatchObject({ code: "invalid_audience" });
		await expect(
			google(googleClaims({ aud: [GOOGLE_WEB, "other"] })),
		).rejects.toMatchObject({ code: "invalid_audience" });
		await expect(
			apple(appleClaims({ aud: "com.other.app" })),
		).rejects.toMatchObject({ code: "invalid_audience" });
	});

	it("checks Google's authorized party", async () => {
		await expect(
			google(googleClaims({ azp: "attacker.apps.googleusercontent.com" })),
		).rejects.toMatchObject({ code: "invalid_audience" });
		await expect(
			google(googleClaims({ azp: undefined })),
		).rejects.toMatchObject({ code: "invalid_audience" });
		await expect(
			google(googleClaims({ azp: GOOGLE_WEB }), { authorizedParties: [] }),
		).resolves.toBeTruthy();
	});

	it("matches Apple nonces against the SHA-256 of the raw nonce", async () => {
		await expect(
			apple(appleClaims(), { nonce: "other-nonce" }),
		).rejects.toMatchObject({ code: "nonce_mismatch" });
		await expect(
			apple(appleClaims({ nonce: "raw-nonce" })),
		).rejects.toMatchObject({ code: "nonce_mismatch" });
		await expect(
			apple(appleClaims({ nonce: undefined })),
		).rejects.toMatchObject({ code: "nonce_mismatch" });
		await expect(apple(appleClaims(), { nonce: null })).rejects.toMatchObject({
			code: "nonce_mismatch",
		});
		await expect(
			apple(appleClaims({ nonce: undefined }), { nonce: null }),
		).resolves.toBeTruthy();
		await expect(
			apple(appleClaims({ nonce: undefined }), {
				nonce: null,
				requireNonce: true,
			}),
		).rejects.toMatchObject({ code: "nonce_required" });
	});

	it("matches Google nonces raw or hashed and skips them unless sent", async () => {
		await expect(
			google(googleClaims({ nonce: "n-1" }), { nonce: "n-1" }),
		).resolves.toBeTruthy();
		await expect(
			google(googleClaims({ nonce: sha256Hex("n-1") }), { nonce: "n-1" }),
		).resolves.toBeTruthy();
		await expect(
			google(googleClaims({ nonce: "n-2" }), { nonce: "n-1" }),
		).rejects.toMatchObject({ code: "nonce_mismatch" });
		await expect(
			google(googleClaims(), { nonce: "n-1" }),
		).rejects.toMatchObject({ code: "nonce_mismatch" });
		// The iOS SDK may embed its own nonce; without requireNonce it is skipped.
		await expect(google(googleClaims({ nonce: "sdk" }))).resolves.toBeTruthy();
		await expect(
			google(googleClaims({ nonce: "sdk" }), { requireNonce: true }),
		).rejects.toMatchObject({ code: "nonce_required" });
	});

	it("refetches the key set for an unknown kid at most once a minute", async () => {
		await google(googleClaims());
		expect(issuer.fetch.calls).toBe(1);
		await google(googleClaims());
		expect(issuer.fetch.calls).toBe(1);
		const rotated = createTestIssuer("rotated-key");
		const unknown = verifyIdToken({
			provider: "google",
			idToken: rotated.token(googleClaims()),
			audiences: [GOOGLE_WEB],
			fetch: issuer.fetch,
			now: Date.now() + 1000,
		});
		await expect(unknown).rejects.toMatchObject({
			message: "The ID token was signed with an unknown key",
		});
		expect(issuer.fetch.calls).toBe(1);
		await expect(
			verifyIdToken({
				provider: "google",
				idToken: rotated.token(googleClaims()),
				audiences: [GOOGLE_WEB],
				fetch: issuer.fetch,
				now: Date.now() + 61_000,
			}),
		).rejects.toMatchObject({
			message: "The ID token was signed with an unknown key",
		});
		expect(issuer.fetch.calls).toBe(2);
	});

	it("fails closed when the key set cannot be loaded", async () => {
		const failing = Object.assign(
			() => Promise.resolve(new Response("down", { status: 503 })),
			{ calls: 0 },
		) as unknown as typeof fetch;
		await expect(
			google(googleClaims(), { fetch: failing }),
		).rejects.toMatchObject({ code: "provider_unavailable", status: 503 });
	});

	it("does not use an expired key set", async () => {
		await google(googleClaims());
		const failing = (() =>
			Promise.reject(new Error("offline"))) as unknown as typeof fetch;
		await expect(
			google(googleClaims(), {
				fetch: failing,
				now: Date.now() + 25 * 60 * 60 * 1000,
			}),
		).rejects.toMatchObject({ code: "provider_unavailable" });
	});
});

describe("jwksCacheTtlMs", () => {
	it("clamps max-age between five minutes and a day", () => {
		expect(jwksCacheTtlMs(null)).toBe(5 * 60 * 1000);
		expect(jwksCacheTtlMs("public, max-age=10")).toBe(5 * 60 * 1000);
		expect(jwksCacheTtlMs("public, max-age=21600")).toBe(21_600_000);
		expect(jwksCacheTtlMs("max-age=999999999")).toBe(24 * 60 * 60 * 1000);
	});
});

describe("idTokenProfile", () => {
	it("treats Apple's string flag and private relay addresses as verified", () => {
		expect(idTokenProfile("apple", appleClaims(), null).emailVerified).toBe(
			true,
		);
		const relay = idTokenProfile(
			"apple",
			appleClaims({
				email: "x1@privaterelay.appleid.com",
				email_verified: undefined,
				is_private_email: "true",
			}),
			null,
		);
		expect(relay.emailVerified).toBe(true);
		expect(
			idTokenProfile("apple", appleClaims({ email_verified: "false" }), null)
				.emailVerified,
		).toBe(false);
	});

	it("links Google emails only for gmail.com or Workspace accounts", () => {
		expect(idTokenProfile("google", googleClaims(), null).emailVerified).toBe(
			true,
		);
		expect(
			idTokenProfile(
				"google",
				googleClaims({ email: "ada@googlemail.com" }),
				null,
			).emailVerified,
		).toBe(true);
		const custom = idTokenProfile(
			"google",
			googleClaims({ email: "ada@example.com" }),
			null,
		);
		expect(custom.emailVerified).toBe(false);
		expect(custom.emailVerifiedForSignUp).toBe(true);
		expect(
			idTokenProfile(
				"google",
				googleClaims({ email: "ada@example.com", hd: "example.com" }),
				null,
			).emailVerified,
		).toBe(true);
		const unverified = idTokenProfile(
			"google",
			googleClaims({ email_verified: false }),
			null,
		);
		expect(unverified.emailVerified).toBe(false);
		expect(unverified.emailVerifiedForSignUp).toBe(false);
	});
});

describe("sanitizeClientName", () => {
	it("trims, collapses whitespace, drops control characters and caps length", () => {
		expect(sanitizeClientName("  Ada\u0000\n Lovelace\u200b ")).toBe(
			"Ada Lovelace",
		);
		expect(sanitizeClientName("x".repeat(500))).toHaveLength(100);
		expect(sanitizeClientName("   ")).toBeNull();
		expect(sanitizeClientName(42)).toBeNull();
	});
});
