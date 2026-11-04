import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import { authMiddleware, createRouteMatcher } from "./auth-middleware.js";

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

	it("redirects protected routes without a session to the hosted sign-in page", () => {
		const response = middleware(
			new NextRequest("https://app.example.com/dashboard/billing?tab=invoices"),
		);
		expect(response.status).toBe(307);
		const location = new URL(response.headers.get("location")!);
		expect(location.pathname).toBe("/_ploy/auth/sign-in");
		expect(location.searchParams.get("redirectTo")).toBe(
			"/dashboard/billing?tab=invoices",
		);
	});

	it("lets requests with a session cookie through", () => {
		const response = middleware(
			new NextRequest("https://app.example.com/dashboard", {
				headers: { cookie: "ploy_session=abc" },
			}),
		);
		expect(response.headers.get("location")).toBeNull();
		expect(response.headers.get("x-middleware-next")).toBe("1");
	});

	it("ignores public routes", () => {
		const response = middleware(new NextRequest("https://app.example.com/"));
		expect(response.headers.get("location")).toBeNull();
	});

	it("returns to this app when sign-in lives on another subdomain", () => {
		const response = authMiddleware({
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
