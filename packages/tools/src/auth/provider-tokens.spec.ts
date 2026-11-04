import { describe, expect, it } from "vitest";

import { openProviderToken, sealProviderToken } from "./provider-tokens.js";

describe("provider token encryption", () => {
	it("round-trips a token for the same secret and identity", () => {
		const sealed = sealProviderToken("secret", "identity-1", "gho_token");
		expect(sealed).not.toContain("gho_token");
		expect(openProviderToken("secret", "identity-1", sealed)).toBe("gho_token");
		expect(sealProviderToken("secret", "identity-1", "gho_token")).not.toBe(
			sealed,
		);
	});

	it("does not open with another secret, another identity or a tampered value", () => {
		const sealed = sealProviderToken("secret", "identity-1", "gho_token");
		expect(openProviderToken("other", "identity-1", sealed)).toBeNull();
		expect(openProviderToken("secret", "identity-2", sealed)).toBeNull();
		const payload = Buffer.from(sealed.slice("v1:".length), "base64url");
		payload[payload.length - 1] ^= 1;
		expect(
			openProviderToken(
				"secret",
				"identity-1",
				`v1:${payload.toString("base64url")}`,
			),
		).toBeNull();
		expect(openProviderToken("secret", "identity-1", "gho_token")).toBeNull();
		expect(openProviderToken("secret", "identity-1", null)).toBeNull();
	});
});
it("binds each ciphertext to its token column", () => {
	const sealed = sealProviderToken(
		"secret",
		"identity-1:refresh_token",
		"refresh",
	);
	expect(
		openProviderToken("secret", "identity-1:access_token", sealed),
	).toBeNull();
	expect(openProviderToken("secret", "identity-1:refresh_token", sealed)).toBe(
		"refresh",
	);
});
