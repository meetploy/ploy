import { beforeEach, describe, expect, it, vi } from "vitest";

import { getProviderToken } from "./auth.js";

const { session, binding } = vi.hoisted(() => ({
	session: { value: null as string | null },
	binding: vi.fn(),
}));

vi.mock("next/headers", () => ({
	cookies: () =>
		Promise.resolve({
			get: () => (session.value ? { value: session.value } : undefined),
		}),
	headers: () => Promise.resolve(new Headers()),
}));
vi.mock("./context.js", () => ({
	getPloyContext: () => ({ env: { PLOY_AUTH: { getProviderToken: binding } } }),
}));

beforeEach(() => {
	session.value = null;
	binding.mockReset();
});

describe("Next.js provider tokens", () => {
	it("forwards the session, not a provider token", async () => {
		session.value = "session-token";
		const token = {
			provider: "github",
			accessToken: "provider-access",
			expiresAt: null,
			scopes: ["repo"],
			missingScopes: [],
		};
		binding.mockResolvedValue(token);
		expect(await getProviderToken("github")).toEqual(token);
		expect(binding).toHaveBeenCalledWith("session-token", "github");
	});
	it("does not call the binding when signed out", async () => {
		expect(await getProviderToken("google")).toBeNull();
		expect(binding).not.toHaveBeenCalled();
	});
	it("propagates temporary failures instead of treating them as revoked grants", async () => {
		session.value = "session-token";
		binding.mockRejectedValue(new Error("Provider token request failed: 503"));
		await expect(getProviderToken("google")).rejects.toThrow("503");
	});
});
