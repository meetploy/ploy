import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { authMiddleware, createRouteMatcher } from "./auth-middleware.js";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("createRouteMatcher", () => {
	it("matches path prefixes on segment boundaries and regexes", () => {
		const match = createRouteMatcher(["/dashboard", /^\/admin/]);
		expect(match("/dashboard")).toBe(true);
		expect(match("/dashboard/settings")).toBe(true);
		expect(match("/dashboards")).toBe(false);
		expect(match("/admin/users")).toBe(true);
		expect(match("/")).toBe(false);
	});
});

describe("authMiddleware", () => {
	const middleware = authMiddleware({ protectedRoutes: ["/dashboard"] });

	it("redirects protected routes without a session to the hosted sign-in page", async () => {
		const response = await middleware(
			new NextRequest("https://app.example.com/dashboard/billing?tab=invoices"),
		);
		expect(response.status).toBe(307);
		const location = new URL(response.headers.get("location")!);
		expect(location.pathname).toBe("/_ploy/auth/sign-in");
		expect(location.searchParams.get("redirectTo")).toBe(
			"/dashboard/billing?tab=invoices",
		);
	});

	it("lets requests with a fresh session through without a refresh", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const response = await middleware(
			new NextRequest("https://app.example.com/dashboard", {
				headers: { cookie: "ploy_session=abc; ploy_session_fresh=1" },
			}),
		);
		expect(response.headers.get("location")).toBeNull();
		expect(response.headers.get("x-middleware-next")).toBe("1");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("passes on the refreshed session cookie when a refresh is due", async () => {
		const fetchMock = vi.fn((_url: URL, _init?: RequestInit) =>
			Promise.resolve(
				new Response(null, {
					headers: [
						["set-cookie", "ploy_session=abc; Max-Age=604800; Path=/"],
						["set-cookie", "ploy_session_fresh=1; Max-Age=86400; Path=/"],
					],
				}),
			),
		);
		vi.stubGlobal("fetch", fetchMock);
		const response = await middleware(
			new NextRequest("https://app.example.com/", {
				headers: { cookie: "ploy_session=abc" },
			}),
		);
		const [url, init] = fetchMock.mock.calls[0];
		expect(url.toString()).toBe("https://app.example.com/_ploy/auth/me");
		expect(new Headers(init?.headers).get("cookie")).toBe("ploy_session=abc");
		expect(response.headers.getSetCookie()).toEqual([
			"ploy_session=abc; Max-Age=604800; Path=/",
			"ploy_session_fresh=1; Max-Age=86400; Path=/",
		]);
		expect(response.headers.get("x-middleware-next")).toBe("1");
	});

	it("lets the request through when the refresh fails", async () => {
		vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
		const response = await middleware(
			new NextRequest("https://app.example.com/dashboard", {
				headers: { cookie: "ploy_session=abc" },
			}),
		);
		expect(response.headers.get("x-middleware-next")).toBe("1");
		expect(response.headers.getSetCookie()).toEqual([]);
	});

	it("skips the refresh when turned off", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		await authMiddleware({ protectedRoutes: [], refreshSession: false })(
			new NextRequest("https://app.example.com/", {
				headers: { cookie: "ploy_session=abc" },
			}),
		);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("ignores public routes", async () => {
		const response = await middleware(
			new NextRequest("https://app.example.com/"),
		);
		expect(response.headers.get("location")).toBeNull();
	});

	it("returns to this app when sign-in lives on another subdomain", async () => {
		const response = await authMiddleware({
			protectedRoutes: ["/dashboard"],
			signInUrl: "https://auth.example.com/_ploy/auth/sign-in",
		})(new NextRequest("https://app.example.com/dashboard?tab=1"));
		const location = new URL(response.headers.get("location")!);
		expect(location.origin).toBe("https://auth.example.com");
		expect(location.searchParams.get("redirectTo")).toBe(
			"https://app.example.com/dashboard?tab=1",
		);
	});
});

it.each([
	"ploy_session=old; ploy_session=new; ploy_session_fresh=1",
	"ploy_session=new; ploy_session_fresh=old; ploy_session_fresh=1",
])(
	"synchronizes ambiguous cookies and forwards every shared-scope write/deletion: %s",
	async (cookie) => {
		const values = [
			"ploy_session_fresh=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
			"ploy_session=new; Max-Age=3600; Domain=example.com; Path=/; HttpOnly; Secure",
			"ploy_session_fresh=1; Max-Age=600; Domain=example.com; Path=/; HttpOnly; Secure",
			"ploy_session_data=; Max-Age=0; Domain=example.com; Path=/",
		];
		const fetchMock = vi.fn(() =>
			Promise.resolve(
				new Response(null, {
					headers: values.map((value): [string, string] => [
						"Set-Cookie",
						value,
					]),
				}),
			),
		);
		vi.stubGlobal("fetch", fetchMock);
		const response = await authMiddleware({ protectedRoutes: ["/dashboard"] })(
			new NextRequest("https://app.example.com/dashboard", {
				headers: { cookie },
			}),
		);
		expect(fetchMock).toHaveBeenCalledOnce();
		expect(response.headers.getSetCookie()).toEqual(values);
	},
);
