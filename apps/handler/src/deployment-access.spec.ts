import { describe, expect, it, vi } from "vitest";

import {
	ACCESS_USER_EMAIL_HEADER,
	ACCESS_USER_ID_HEADER,
	enforceDeploymentAccess,
	safeReturnPath,
	stripAccessIdentity,
	type DeploymentAccessContext,
} from "./deployment-access.js";

const TOKEN = "a".repeat(43);

function context(
	internal: (url: string, init?: RequestInit) => Promise<Response>,
): DeploymentAccessContext {
	return {
		internal: { fetch: vi.fn(internal) as never },
		memoryCache: {
			read: async (key, factory) => (await factory(key)).value,
		},
		projectId: "proj1",
		host: "app.ploy.app",
		publicOrigin: "https://app.ploy.app",
		signInUrl: "https://ploy.dev/deployment-access",
	};
}

function body(init?: RequestInit): Record<string, string> {
	return JSON.parse(String(init?.body)) as Record<string, string>;
}

describe("deployment access", () => {
	it("sends a browser without a session to the dashboard", async () => {
		const ctx = context(async () => {
			throw new Error("no session, no call");
		});
		const result = await enforceDeploymentAccess(
			new Request("https://app.ploy.app/admin?tab=1", {
				headers: { Accept: "text/html" },
			}),
			ctx,
		);

		expect("response" in result).toBe(true);
		if (!("response" in result)) {
			return;
		}
		expect(result.response.status).toBe(302);
		const location = new URL(result.response.headers.get("Location")!);
		expect(location.origin + location.pathname).toBe(
			"https://ploy.dev/deployment-access",
		);
		expect(location.searchParams.get("project")).toBe("proj1");
		expect(location.searchParams.get("origin")).toBe("https://app.ploy.app");
		expect(location.searchParams.get("path")).toBe("/admin?tab=1");
	});

	it("answers 401 to an API call without a session", async () => {
		const result = await enforceDeploymentAccess(
			new Request("https://app.ploy.app/v1/models"),
			context(async () => new Response(null, { status: 403 })),
		);

		expect("response" in result && result.response.status).toBe(401);
	});

	it("rejects a session the internal service does not know", async () => {
		const result = await enforceDeploymentAccess(
			new Request("https://app.ploy.app/v1/models", {
				headers: { Cookie: `__Host-ploy-access=${TOKEN}` },
			}),
			context(async () => new Response(null, { status: 403 })),
		);

		expect("response" in result && result.response.status).toBe(401);
	});

	it("serves a valid session without the cookie and with the user", async () => {
		const ctx = context(async (url, init) => {
			expect(url).toBe("http://internal/deployment-access/verify");
			expect(body(init)).toEqual({
				token: TOKEN,
				projectId: "proj1",
				host: "app.ploy.app",
			});
			return Response.json({ user: { id: "user1", email: "a@b.co" } });
		});
		const result = await enforceDeploymentAccess(
			new Request("https://app.ploy.app/admin", {
				headers: {
					Cookie: `theme=dark; __Host-ploy-access=${TOKEN}; other=1`,
				},
			}),
			ctx,
		);

		expect("request" in result).toBe(true);
		if (!("request" in result)) {
			return;
		}
		expect(result.request.headers.get("Cookie")).toBe("theme=dark; other=1");
		expect(result.request.headers.get(ACCESS_USER_ID_HEADER)).toBe("user1");
		expect(result.request.headers.get(ACCESS_USER_EMAIL_HEADER)).toBe("a@b.co");
	});

	it("trades a callback code for a host-only session cookie", async () => {
		const ctx = context(async (url, init) => {
			expect(url).toBe("http://internal/deployment-access/exchange");
			expect(body(init)).toEqual({
				code: TOKEN,
				projectId: "proj1",
				host: "app.ploy.app",
			});
			return Response.json({
				token: "b".repeat(43),
				maxAgeSeconds: 60,
				user: { id: "user1", email: "a@b.co" },
			});
		});
		const result = await enforceDeploymentAccess(
			new Request(
				`https://app.ploy.app/_ploy/access/callback?code=${TOKEN}&path=%2Fadmin`,
			),
			ctx,
		);

		expect("response" in result).toBe(true);
		if (!("response" in result)) {
			return;
		}
		expect(result.response.status).toBe(302);
		expect(result.response.headers.get("Location")).toBe("/admin");
		const cookie = result.response.headers.get("Set-Cookie")!;
		expect(cookie).toContain(`__Host-ploy-access=${"b".repeat(43)}`);
		expect(cookie).toContain("HttpOnly");
		expect(cookie).toContain("Secure");
		expect(cookie).toContain("Path=/");
		expect(cookie).not.toContain("Domain");
	});

	it("refuses an expired callback code", async () => {
		const result = await enforceDeploymentAccess(
			new Request(`https://app.ploy.app/_ploy/access/callback?code=${TOKEN}`),
			context(async () => new Response(null, { status: 403 })),
		);

		expect("response" in result && result.response.status).toBe(403);
	});

	it("fails closed when the access service is down", async () => {
		await expect(
			enforceDeploymentAccess(
				new Request("https://app.ploy.app/", {
					headers: { Cookie: `__Host-ploy-access=${TOKEN}` },
				}),
				context(async () => new Response(null, { status: 503 })),
			),
		).rejects.toThrow();
	});

	it("only returns to same-origin paths", () => {
		expect(safeReturnPath("/admin?x=1")).toBe("/admin?x=1");
		expect(safeReturnPath("//evil.example")).toBe("/");
		expect(safeReturnPath("https://evil.example")).toBe("/");
		expect(safeReturnPath("/\\evil.example")).toBe("/");
		expect(safeReturnPath(null)).toBe("/");
	});

	it("drops identity headers a client or calling worker sent", () => {
		const request = stripAccessIdentity(
			new Request("https://app.ploy.app/", {
				headers: {
					[ACCESS_USER_ID_HEADER]: "forged",
					[ACCESS_USER_EMAIL_HEADER]: "forged@example.com",
				},
			}),
		);
		expect(request.headers.get(ACCESS_USER_ID_HEADER)).toBeNull();
		expect(request.headers.get(ACCESS_USER_EMAIL_HEADER)).toBeNull();
	});
});
