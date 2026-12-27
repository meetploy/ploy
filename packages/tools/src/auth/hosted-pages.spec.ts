import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { escapeHtml } from "./hosted-pages.js";
import { createMemoryRateLimiter } from "./rate-limit.js";
import { createAuthRoutes } from "./routes.js";
import { PLOY_AUTH_TABLES } from "./schema.js";
import { SESSION_COOKIE } from "./tokens.js";

import type {
	AuthEmailMessage,
	AuthEmailSender,
	AuthRuntime,
	AuthSettings,
} from "./types.js";

let scope = 0;

function inbox(): AuthEmailSender & { sent: AuthEmailMessage[] } {
	const sent: AuthEmailMessage[] = [];
	return {
		sent,
		send: (message) => {
			sent.push(message);
			return Promise.resolve();
		},
	};
}

function setup(
	settings: Partial<AuthSettings> = {},
	rpName = "Acme Store",
	email: AuthEmailSender | null = null,
) {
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
			magicLinkEnabled: false,
			emailCodeEnabled: false,
			allowSignups: true,
			requireName: false,
			sessionExpiry: 3600,
			requireEmailVerification: false,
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
		email,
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

	it("links to password reset only when email is configured", async () => {
		const without = await (await setup().request("/sign-in")).text();
		expect(without).not.toContain("Forgot password?");
		const html = await (
			await setup({}, "Acme Store", inbox()).request("/sign-in?redirectTo=/app")
		).text();
		expect(html).toContain(
			`href="forgot-password?redirectTo=${encodeURIComponent("https://app.example.com/app")}"`,
		);
		expect(html).toContain('id="resend"');
	});

	it("shows a notice after a password reset", async () => {
		const html = await (
			await setup().request("/sign-in?ploy_auth_status=password_reset")
		).text();
		expect(html).toContain("Your password was changed.");
	});

	it("serves the forgot-password page with the same CSP", async () => {
		const res = await setup({}, "Acme Store", inbox()).request(
			"/forgot-password?redirectTo=https://evil.com",
		);
		expect(res.status).toBe(200);
		const nonce = /script-src 'nonce-([^']+)'/.exec(
			res.headers.get("Content-Security-Policy")!,
		)?.[1];
		const html = await res.text();
		expect(html).toContain(`<script nonce="${nonce}">`);
		expect(html).toContain('"mode":"forgot-password"');
		expect(html).toContain('id="form"');
		expect(html).not.toContain("evil.com");
	});

	it("explains when password reset is unavailable", async () => {
		const html = await (await setup().request("/forgot-password")).text();
		expect(html).toContain("Password reset is not available for this app.");
		expect(html).not.toContain('id="form"');
	});

	it("offers a sign-in link only when email is configured", async () => {
		const without = await (
			await setup({ magicLinkEnabled: true }).request("/sign-in")
		).text();
		expect(without).not.toContain('id="magic"');
		const html = await (
			await setup({ magicLinkEnabled: true }, "Acme Store", inbox()).request(
				"/sign-in",
			)
		).text();
		expect(html).toContain('id="magic"');
		expect(html).toContain("Email me a sign-in link");
		expect(html).toContain('id="password"');
		expect(html).toContain('"magicLinkPrimary":false');
	});

	it("makes the sign-in link the main action without passwords", async () => {
		const html = await (
			await setup(
				{
					passwordEnabled: false,
					passkeyEnabled: false,
					magicLinkEnabled: true,
					requireName: true,
					providers: {},
				},
				"Acme Store",
				inbox(),
			).request("/sign-in")
		).text();
		expect(html).toContain('id="form"');
		expect(html).not.toContain('id="password"');
		expect(html).not.toContain('id="magic"');
		expect(html).toContain(
			'<button type="submit" class="primary">Email me a sign-in link</button>',
		);
		expect(html).toContain('"magicLinkPrimary":true');
		expect(html).toContain('<div id="name-row" hidden>');
	});

	it("adds a code entry step when sign-in codes are enabled", async () => {
		const without = await (
			await setup({ emailCodeEnabled: true }).request("/sign-in")
		).text();
		expect(without).not.toContain('id="code-form"');

		const codeOnly = await (
			await setup(
				{
					passwordEnabled: false,
					passkeyEnabled: false,
					emailCodeEnabled: true,
				},
				"Acme Store",
				inbox(),
			).request("/sign-in")
		).text();
		expect(codeOnly).toContain(
			'<button type="submit" class="primary">Email me a sign-in code</button>',
		);
		expect(codeOnly).toContain('<form id="code-form" method="post" hidden>');
		expect(codeOnly).toContain('autocomplete="one-time-code"');
		expect(codeOnly).toContain('"emailCode":true');
		expect(codeOnly).toContain('"magicLinkPrimary":true');

		const both = await (
			await setup(
				{ magicLinkEnabled: true, emailCodeEnabled: true },
				"Acme Store",
				inbox(),
			).request("/sign-up")
		).text();
		expect(both).toContain('id="magic"');
		expect(both).toContain("Email me a sign-in link");
		expect(both).toContain('<form id="code-form" method="post" hidden>');
		expect(both).toContain('"magicLink":true');
	});

	it("confirms a sign-in link with a form post and escapes the token", async () => {
		const sender = inbox();
		const app = setup({ magicLinkEnabled: true }, "Acme Store", sender);
		await app.request("/magic-link", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email: "a@example.com", redirect: "/app" }),
		});
		await new Promise((resolve) => {
			setTimeout(resolve, 0);
		});
		const link = new URL(
			/https:\/\/\S+magic-link\/verify\S+/.exec(sender.sent.at(-1)!.text)![0],
		);
		const res = await app.request(`/magic-link/verify${link.search}`);
		const nonce = /script-src 'nonce-([^']+)'/.exec(
			res.headers.get("Content-Security-Policy")!,
		)?.[1];
		const html = await res.text();
		expect(html).toContain(`<script nonce="${nonce}">`);
		expect(html).toContain('action="verify"');
		expect(html).toContain(
			`value="${escapeHtml("https://app.example.com/app")}"`,
		);
		expect(html).toContain("Continue as a@example.com");
		expect(html).toContain(
			`href="../sign-in?redirectTo=${encodeURIComponent("https://app.example.com/app")}"`,
		);

		const forged = await (
			await app.request(
				`/magic-link/verify?token=${encodeURIComponent('"><script>alert(1)</script>')}`,
			)
		).text();
		expect(forged).not.toContain("<script>alert(1)");
		expect(forged).toContain("This link is invalid or has expired.");
		expect(forged).not.toContain('<form id="magic-form"');
	});

	it("serves a reset page for a valid link and escapes the token", async () => {
		const sender = inbox();
		const app = setup({}, "Acme Store", sender);
		await app.request("/signup", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email: "a@example.com", password: "password123" }),
		});
		await app.request("/password/forgot", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email: "a@example.com" }),
		});
		const link = new URL(
			/https:\/\/\S+reset-password\S+/.exec(sender.sent.at(-1)!.text)![0],
		);
		const valid = await (
			await app.request(`/reset-password${link.search}`)
		).text();
		expect(valid).toContain('"mode":"reset-password"');
		expect(valid).toContain('id="confirm"');

		const forged = await (
			await app.request(
				`/reset-password?token=${encodeURIComponent("</script><script>alert(1)</script>")}`,
			)
		).text();
		expect(forged).not.toContain("<script>alert(1)");
		expect(forged).toContain("This link is invalid or has expired.");
		expect(forged).not.toContain('id="form"');
	});
});
