import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { escapeHtml } from "./hosted-pages.js";
import { createMemoryRateLimiter } from "./rate-limit.js";
import { createAuthRoutes } from "./routes.js";
import { PLOY_AUTH_TABLES } from "./schema.js";
import { SESSION_COOKIE } from "./tokens.js";

import type { AuthRuntime, AuthSettings } from "./types.js";

let scope = 0;

function setup(settings: Partial<AuthSettings> = {}, rpName = "Acme Store") {
	const db = new DatabaseSync(":memory:");
	const runtime: AuthRuntime = {
		scope: `hosted-${++scope}`,
		store: {
			query: <T>(sql: string, params: unknown[] = []) =>
				Promise.resolve(
					db.prepare(sql).all(...(params as SQLInputValue[])) as T[],
				),
			execute: (sql, params = []) => {
				db.prepare(sql).run(...(params as SQLInputValue[]));
				return Promise.resolve();
			},
			exec: (sql) => {
				db.exec(sql);
				return Promise.resolve();
			},
		},
		tables: PLOY_AUTH_TABLES,
		secret: "secret",
		settings: {
			passwordEnabled: true,
			passkeyEnabled: true,
			allowSignups: true,
			requireName: false,
			sessionExpiry: 3600,
			providers: { github: { clientId: "id", clientSecret: "s" } },
			...settings,
		},
		authBaseUrl: "https://app.example.com/_ploy/auth",
		appOrigin: "https://app.example.com",
		isAllowedAppOrigin: (origin) => origin === "https://app.example.com",
		clientIp: "203.0.113.1",
		secureCookies: true,
		rateLimiter: createMemoryRateLimiter(),
		rpName,
	};
	return createAuthRoutes({ resolveRuntime: () => runtime });
}

describe("hosted pages", () => {
	it("serves a self-contained sign-in page with a strict CSP", async () => {
		const res = await setup().request("/sign-in?redirectTo=/dashboard");
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toContain("text/html");
		const csp = res.headers.get("Content-Security-Policy")!;
		const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
		expect(nonce).toBeTruthy();
		expect(csp).toContain("frame-ancestors 'none'");
		const html = await res.text();
		expect(html).toContain(`<script nonce="${nonce}">`);
		expect(html).toContain('data-provider="github"');
		expect(html).toContain('id="passkey"');
		expect(html).toContain('"redirectTo":"https://app.example.com/dashboard"');
		expect(html).not.toMatch(/<script src=/);
	});

	it("never embeds an off-site redirect", async () => {
		const html = await (
			await setup().request("/sign-in?redirectTo=https://evil.com/steal")
		).text();
		expect(html).not.toContain("evil.com");
		expect(html).toContain('"redirectTo":"https://app.example.com/"');
	});

	it("escapes the app name", async () => {
		const html = await (
			await setup({}, '<img src=x onerror="alert(1)">').request("/sign-in")
		).text();
		expect(html).not.toContain("<img src=x");
		expect(html).toContain(escapeHtml('<img src=x onerror="alert(1)">'));
	});

	it("shows only the enabled methods", async () => {
		const html = await (
			await setup({ passwordEnabled: false, providers: {} }).request("/sign-in")
		).text();
		expect(html).not.toContain('id="password"');
		expect(html).not.toContain('data-provider="');
		expect(html).toContain("Sign in with a passkey");
	});

	it("explains when sign-ups are closed", async () => {
		const html = await (
			await setup({ allowSignups: false }).request("/sign-up")
		).text();
		expect(html).toContain("Sign-ups are disabled for this app.");
		expect(html).not.toContain('id="form"');
	});

	it("shows the error from a failed social sign-in", async () => {
		const html = await (
			await setup().request("/sign-in?ploy_auth_error=access_denied")
		).text();
		expect(html).toContain("Sign-in was cancelled.");
	});

	it("redirects signed-in users straight to their destination", async () => {
		const app = setup();
		const signup = await app.request("/signup", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email: "a@example.com", password: "password123" }),
		});
		const token = /ploy_session=([^;]+)/.exec(
			signup.headers.get("Set-Cookie") ?? "",
		)?.[1];
		const res = await app.request("/sign-in?redirectTo=/app", {
			headers: { Cookie: `${SESSION_COOKIE}=${token}` },
		});
		expect(res.status).toBe(302);
		expect(res.headers.get("Location")).toBe("https://app.example.com/app");
	});
});
