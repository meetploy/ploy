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
	headers: () => Promise.resolve(new Headers({ cookie: rawCookie.value })),
}));
vi.mock("./context.js", () => ({
	getPloyContext: () => ({
		env: { PLOY_AUTH: { getProviderToken: binding, getUser } },
	}),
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
const rawCookie = vi.hoisted(() => ({ value: "" }));
const getUser = vi.hoisted(() => vi.fn());
function sharedCandidate() {
	return `e30.${Buffer.from(JSON.stringify({ cookieDomain: "example.com" })).toString("base64url")}.candidate`;
}
beforeEach(() => {
	rawCookie.value = "";
	getUser.mockReset();
	getUser.mockResolvedValue({ id: "verified-user" });
});

describe("provider token cookie selection", () => {
	it("ignores forged shared-domain claims before forwarding the host cookie", async () => {
		const forged = sharedCandidate();
		session.value = "host-session";
		rawCookie.value = `ploy_session=host-session; ploy_session=${forged}`;
		getUser.mockImplementation((token: string) =>
			Promise.resolve(token === "host-session" ? { id: "host-user" } : null),
		);
		binding.mockResolvedValue(null);
		await getProviderToken("github");
		expect(getUser).toHaveBeenCalledWith(forged);
		expect(binding).toHaveBeenCalledWith("host-session", "github");
	});
	it("forwards a verified shared cookie rather than a stale host cookie", async () => {
		const shared = sharedCandidate();
		session.value = "stale-host-session";
		rawCookie.value = `ploy_session=stale-host-session; ploy_session=${shared}`;
		getUser.mockResolvedValue({ id: "verified-user" });
		binding.mockResolvedValue(null);
		expect(await getProviderToken("google")).toBeNull();
		expect(binding).toHaveBeenCalledWith(shared, "google");
	});
});
it("does not retrieve provider credentials after an authoritative session rejection", async () => {
	session.value = "session-from-disabled-domain";
	getUser.mockResolvedValue(null);
	binding.mockResolvedValue({
		provider: "github",
		accessToken: "must-not-return",
	});
	expect(await getProviderToken("github")).toBeNull();
	expect(binding).not.toHaveBeenCalled();
});
