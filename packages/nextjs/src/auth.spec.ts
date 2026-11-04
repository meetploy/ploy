import { beforeEach, describe, expect, it, vi } from "vitest";

import { auth, currentUser, getSessionToken, protect } from "./auth.js";

const { cookieStore, headerStore, getUser, redirect } = vi.hoisted(() => ({
	cookieStore: new Map<string, string>(),
	headerStore: new Headers(),
	getUser: vi.fn(),
	redirect: vi.fn((url: string) => {
		throw new Error(`NEXT_REDIRECT:${url}`);
	}),
}));

vi.mock("next/headers", () => ({
	cookies: () =>
		Promise.resolve({
			get: (name: string) =>
				cookieStore.has(name) ? { value: cookieStore.get(name) } : undefined,
		}),
	headers: () => Promise.resolve(headerStore),
}));
vi.mock("next/navigation", () => ({ redirect }));
vi.mock("react", () => ({ cache: <T>(fn: T) => fn }));
vi.mock("./context.js", () => ({
	getPloyContext: () => ({ env: { PLOY_AUTH: { getUser } } }),
}));

const user = {
	id: "u1",
	email: "ada@example.com",
	emailVerified: true,
	createdAt: "2026-01-01T00:00:00.000Z",
	metadata: null,
};

beforeEach(() => {
	cookieStore.clear();
	headerStore.delete("authorization");
	getUser.mockReset();
	redirect.mockClear();
});

describe("Next.js auth helpers", () => {
	it("reads the session cookie, then a bearer header", async () => {
		expect(await getSessionToken()).toBeNull();
		headerStore.set("authorization", "Bearer from-header");
		expect(await getSessionToken()).toBe("from-header");
		cookieStore.set("ploy_session", "from-cookie");
		expect(await getSessionToken()).toBe("from-cookie");
	});

	it("resolves the user through the PLOY_AUTH binding", async () => {
		cookieStore.set("ploy_session", "tok");
		getUser.mockResolvedValue(user);
		expect(await currentUser()).toEqual(user);
		expect(getUser).toHaveBeenCalledWith("tok");
		expect(await auth()).toEqual({ userId: "u1", user, token: "tok" });
	});

	it("returns an empty state for an invalid session", async () => {
		cookieStore.set("ploy_session", "revoked");
		getUser.mockResolvedValue(null);
		expect(await auth()).toEqual({ userId: null, user: null, token: null });
	});

	it("redirects to the hosted sign-in page when signed out", async () => {
		await expect(protect({ returnTo: "/dashboard" })).rejects.toThrow(
			"NEXT_REDIRECT:/_ploy/auth/sign-in?redirectTo=%2Fdashboard",
		);
		await expect(
			protect({ signInUrl: "/login", returnTo: "/x" }),
		).rejects.toThrow("NEXT_REDIRECT:/login?redirectTo=%2Fx");
	});

	it("returns to this app when sign-in lives on another subdomain", async () => {
		headerStore.set("host", "app.example.com");
		await expect(
			protect({
				signInUrl: "https://auth.example.com/_ploy/auth/sign-in",
				returnTo: "/dashboard",
			}),
		).rejects.toThrow(
			`NEXT_REDIRECT:https://auth.example.com/_ploy/auth/sign-in?redirectTo=${encodeURIComponent("https://app.example.com/dashboard")}`,
		);
		headerStore.delete("host");
	});
});
describe("duplicate session cookies", () => {
	it("prefers an authenticated shared token over an older host-only cookie", async () => {
		const shared = `header.${Buffer.from(JSON.stringify({ cookieDomain: "example.com" })).toString("base64url")}.signature`;
		cookieStore.set("ploy_session", "old-host-session");
		headerStore.set(
			"cookie",
			`ploy_session=old-host-session; ploy_session=${shared}`,
		);
		getUser.mockImplementation(async (token: string) =>
			token === shared ? user : null,
		);
		try {
			expect(await getSessionToken()).toBe(shared);
			expect(await currentUser()).toEqual(user);
			expect(getUser).toHaveBeenCalledWith(shared);
		} finally {
			headerStore.delete("cookie");
		}
	});
	it("never trusts a domain claim without binding verification", async () => {
		const forged = `header.${Buffer.from(JSON.stringify({ cookieDomain: "example.com" })).toString("base64url")}.forged`;
		cookieStore.set("ploy_session", "old-host-session");
		headerStore.set(
			"cookie",
			`ploy_session=old-host-session; ploy_session=${forged}`,
		);
		getUser.mockResolvedValue(null);
		try {
			expect(await getSessionToken()).toBe("old-host-session");
			expect(await currentUser()).toBeNull();
			expect(getUser).toHaveBeenCalledWith(forged);
		} finally {
			headerStore.delete("cookie");
		}
	});
});
