import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initializeDatabases, type DatabaseManager } from "@/utils/sqlite.js";

import { runAuthHook } from "@meetploy/shared";

import {
	createEmulatorAuthRoutes,
	emulatorAuthProviders,
	emulatorCookieDomain,
	emulatorCookieDomainError,
	isLocalOrigin,
} from "./auth-service.js";
import { createDashboardRoutes } from "./dashboard-routes.js";
import { getEmulatorEmail, listEmulatorEmails } from "./email-service.js";

let dir: string;
let manager: DatabaseManager;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ploy-auth-emulator-"));
	manager = initializeDatabases(dir);
});

afterEach(() => {
	manager.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("emulator cookie domain", () => {
	it("only accepts localhost subdomains", () => {
		expect(emulatorCookieDomainError("myapp.localhost")).toBeNull();
		expect(emulatorCookieDomainError("localhost")).not.toBeNull();
		expect(emulatorCookieDomainError("example.com")).not.toBeNull();
	});

	it("applies only to hosts under the domain", () => {
		expect(
			emulatorCookieDomain(
				"myapp.localhost",
				"http://app.myapp.localhost:3000",
			),
		).toBe("myapp.localhost");
		expect(
			emulatorCookieDomain("myapp.localhost", "http://localhost:3000"),
		).toBeNull();
		expect(emulatorCookieDomain(null, "http://app.myapp.localhost")).toBeNull();
	});

	it("scopes the local session cookie to the saved domain", async () => {
		manager.emulatorDb
			.prepare(
				"UPDATE auth_settings SET cookie_domain = 'myapp.localhost', require_email_verification = 0 WHERE id = 1",
			)
			.run();
		const app = createEmulatorAuthRoutes(manager.emulatorDb, {});
		const signup = await app.request("http://localhost:4003/signup", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: "http://app.myapp.localhost:3000",
				"X-Forwarded-Host": "app.myapp.localhost:3000",
			},
			body: JSON.stringify({
				email: "shared@example.com",
				password: "password123",
			}),
		});
		expect(signup.status).toBe(200);
		expect(
			signup.headers
				.getSetCookie()
				.some((cookie) => cookie.includes("Domain=myapp.localhost")),
		).toBe(true);
	});
});

describe("emulator auth", () => {
	it("signs up into the emulator database and honors dashboard settings", async () => {
		const app = createEmulatorAuthRoutes(manager.emulatorDb, {});
		const signup = await app.request("http://localhost:4003/signup", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				email: "dev@example.com",
				password: "password123",
			}),
		});
		expect(signup.status).toBe(200);
		expect(signup.headers.get("Set-Cookie") ?? "").not.toContain(
			"ploy_session=",
		);

		manager.emulatorDb
			.prepare("UPDATE auth_settings SET allow_signups = 0 WHERE id = 1")
			.run();
		const blocked = await app.request("http://localhost:4003/signup", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				email: "other@example.com",
				password: "password123",
			}),
		});
		expect(blocked.status).toBe(403);
	});

	it("runs the local worker's auth hooks", async () => {
		const worker = vi.fn((_url: string | URL | Request, init?: RequestInit) =>
			runAuthHook(
				{
					auth: {
						beforeSignUp: (event: { email: string }) =>
							event.email.endsWith("@blocked.test")
								? { allow: false, message: "Not here." }
								: { metadata: { source: "hook" } },
					},
				},
				new Request("http://localhost:8787/", init),
				{},
				{},
			),
		);
		vi.stubGlobal("fetch", worker);
		try {
			const app = createEmulatorAuthRoutes(
				manager.emulatorDb,
				{},
				"http://localhost:8787",
			);
			const signup = (email: string) =>
				app.request("http://localhost:4003/signup", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ email, password: "password123" }),
				});
			const blocked = await signup("dev@blocked.test");
			expect(blocked.status).toBe(403);
			expect(await blocked.json()).toMatchObject({
				code: "signup_blocked",
				message: "Not here.",
			});
			const allowed = await signup("dev@example.com");
			expect(await allowed.json()).toMatchObject({
				user: { metadata: { source: "hook" } },
			});
			expect(worker.mock.calls[0]?.[0]).toBe("http://localhost:8787");
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("applies the local session settings", async () => {
		manager.emulatorDb
			.prepare(
				"UPDATE auth_settings SET require_email_verification = 0, session_update_age = 0, session_cookie_cache_max_age = 60 WHERE id = 1",
			)
			.run();
		const app = createEmulatorAuthRoutes(manager.emulatorDb, {});
		const signup = await app.request("http://localhost:4003/signup", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				email: "dev@example.com",
				password: "password123",
			}),
		});
		const session = /ploy_session=([^;]+)/.exec(
			signup.headers.getSetCookie().join("\n"),
		)?.[1];
		expect(signup.headers.getSetCookie()).toContainEqual(
			expect.stringMatching(/^ploy_session_fresh=1; Max-Age=604800;/),
		);
		const me = await app.request("http://localhost:4003/me", {
			headers: { Cookie: `ploy_session=${session}` },
		});
		expect(me.headers.getSetCookie()).toContainEqual(
			expect.stringMatching(/^ploy_session_data=[^;]+; Max-Age=60;/),
		);
	});

	it("issues passkey options for the local app origin", async () => {
		const app = createEmulatorAuthRoutes(manager.emulatorDb, {});
		const res = await app.request(
			"http://localhost:4003/passkey/login/options",
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: "http://localhost:3000",
				},
				body: "{}",
			},
		);
		expect(res.status).toBe(200);
		const { options } = (await res.json()) as { options: { rpId: string } };
		expect(options.rpId).toBe("localhost");
	});

	it("enables social providers from env credentials", async () => {
		expect(
			Object.keys(
				emulatorAuthProviders({
					PLOY_AUTH_GITHUB_CLIENT_ID: "id",
					PLOY_AUTH_GITHUB_CLIENT_SECRET: "secret",
					PLOY_AUTH_GOOGLE_CLIENT_ID: "only-id",
				}),
			),
		).toEqual(["github"]);

		const app = createEmulatorAuthRoutes(manager.emulatorDb, {
			PLOY_AUTH_GITHUB_CLIENT_ID: "id",
			PLOY_AUTH_GITHUB_CLIENT_SECRET: "secret",
		});
		const res = await app.request(
			"http://localhost:4003/oauth/github?redirectTo=http://localhost:3000/app",
			{ headers: { "X-Forwarded-Host": "localhost:3000" } },
		);
		const location = new URL(res.headers.get("Location") ?? "");
		expect(location.searchParams.get("redirect_uri")).toBe(
			"http://localhost:3000/_ploy/auth/callback/github",
		);
	});

	it("captures auth emails in the local inbox", async () => {
		const app = createEmulatorAuthRoutes(manager.emulatorDb, {});
		const config = await app.request("http://localhost:4003/config");
		expect(await config.json()).toMatchObject({
			emailVerificationRequired: true,
			passwordResetEnabled: true,
		});
		await app.request("http://localhost:4003/signup", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Forwarded-Host": "localhost:3000",
			},
			body: JSON.stringify({
				email: "dev@example.com",
				password: "password123",
			}),
		});
		const [summary] = listEmulatorEmails(manager.emulatorDb);
		expect(summary).toMatchObject({
			to: "dev@example.com",
			subject: "Verify your email for Ploy Dev",
		});
		const email = getEmulatorEmail(manager.emulatorDb, summary.id);
		expect(email?.text).toContain(
			"http://localhost:3000/_ploy/auth/email/verify?token=",
		);
	});

	it("sends sign-in links to the local inbox", async () => {
		const app = createEmulatorAuthRoutes(manager.emulatorDb, {});
		const config = await app.request("http://localhost:4003/config");
		expect(await config.json()).toMatchObject({
			magicLink: true,
			emailCode: true,
		});
		const res = await app.request("http://localhost:4003/magic-link", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Forwarded-Host": "localhost:3000",
			},
			body: JSON.stringify({ email: "dev@example.com" }),
		});
		expect(res.status).toBe(200);
		await new Promise((resolve) => {
			setTimeout(resolve, 0);
		});
		const [summary] = listEmulatorEmails(manager.emulatorDb);
		// Links and codes are both on in `ploy dev`, so one email carries both.
		expect(summary).toMatchObject({
			to: "dev@example.com",
			subject: expect.stringMatching(
				/^\d{6} is your code to finish signing up for Ploy Dev$/,
			),
		});
		const email = getEmulatorEmail(manager.emulatorDb, summary.id);
		const link = new URL(/https?:\/\/\S+/.exec(email?.text ?? "")![0]);
		expect(link.origin + link.pathname).toBe(
			"http://localhost:3000/_ploy/auth/magic-link/verify",
		);

		const verify = await app.request(
			"http://localhost:4003/magic-link/verify",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ token: link.searchParams.get("token") }),
			},
		);
		expect(await verify.json()).toMatchObject({
			user: { email: "dev@example.com", emailVerified: true },
		});
		expect(
			manager.emulatorDb
				.prepare("SELECT used_at FROM auth_tokens WHERE purpose = 'magic_link'")
				.get(),
		).toMatchObject({ used_at: expect.any(String) });
	});

	it("signs in with an emailed code and applies saved templates", async () => {
		manager.emulatorDb
			.prepare("UPDATE auth_settings SET email_templates = ? WHERE id = 1")
			.run(JSON.stringify({ email_code: { body: "Hi <{{email}}>" } }));
		const app = createEmulatorAuthRoutes(manager.emulatorDb, {});
		const res = await app.request("http://localhost:4003/email-code", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email: "code@example.com" }),
		});
		expect(res.status).toBe(200);
		await new Promise((resolve) => {
			setTimeout(resolve, 0);
		});
		const [summary] = listEmulatorEmails(manager.emulatorDb);
		const email = getEmulatorEmail(manager.emulatorDb, summary.id);
		expect(email?.html).toContain("Hi &lt;code@example.com&gt;");
		const code = /Your code: (\d{6})/.exec(email?.text ?? "")![1];
		const verify = await app.request(
			"http://localhost:4003/email-code/verify",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ email: "code@example.com", code }),
			},
		);
		expect(await verify.json()).toMatchObject({
			user: { email: "code@example.com", emailVerified: true },
		});
	});

	it("only trusts local origins", () => {
		expect(isLocalOrigin("http://localhost:3000")).toBe(true);
		expect(isLocalOrigin("http://app.localhost:3000")).toBe(true);
		expect(isLocalOrigin("https://example.com")).toBe(false);
	});
});

it("requires verification before issuing a new local session", async () => {
	const app = createEmulatorAuthRoutes(manager.emulatorDb, {});
	const response = await app.request("http://localhost:4003/signup", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			email: "verify@example.com",
			password: "password123",
		}),
	});
	expect(response.status).toBe(200);
	const cookies = response.headers.get("Set-Cookie") ?? "";
	expect(cookies).not.toContain("ploy_session=");
	expect(cookies).toContain("ploy_auth_verify=");
	expect(await response.json()).toMatchObject({
		emailVerificationRequired: true,
	});
});

it("preserves a saved verification opt-out on emulator restart", async () => {
	manager.emulatorDb
		.prepare(
			"UPDATE auth_settings SET require_email_verification = 0 WHERE id = 1",
		)
		.run();
	manager.close();
	manager = initializeDatabases(dir);
	const app = createEmulatorAuthRoutes(manager.emulatorDb, {});
	expect(
		await (await app.request("http://localhost:4003/config")).json(),
	).toMatchObject({ emailVerificationRequired: false });
	const response = await app.request("http://localhost:4003/signup", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			email: "optout@example.com",
			password: "password123",
		}),
	});
	expect(response.status).toBe(200);
	expect(response.headers.get("Set-Cookie")).toContain("ploy_session=");
});

it("defaults to verification when the local settings row is absent", async () => {
	manager.emulatorDb.prepare("DELETE FROM auth_settings WHERE id = 1").run();
	const app = createEmulatorAuthRoutes(manager.emulatorDb, {});
	expect(
		await (await app.request("http://localhost:4003/config")).json(),
	).toMatchObject({ emailVerificationRequired: true });
});

it("migrates legacy short session lifetimes to a refreshable interval", () => {
	manager.emulatorDb
		.prepare(
			"UPDATE auth_settings SET session_token_expiry = 300, session_update_age = 86400 WHERE id = 1",
		)
		.run();
	manager.close();
	manager = initializeDatabases(dir);
	expect(
		manager.emulatorDb
			.prepare("SELECT session_update_age FROM auth_settings WHERE id = 1")
			.get(),
	).toMatchObject({ session_update_age: 150 });
});

it("normalizes an omitted interval when updating the emulator idle lifetime", async () => {
	const app = new Hono();
	createDashboardRoutes(app, manager, { auth: { binding: "AUTH_DB" } });
	const update = (body: object) =>
		app.request("/api/auth/settings", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	const response = await update({ sessionTokenExpiry: 300 });
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		sessionTokenExpiry: 300,
		sessionUpdateAge: 150,
	});
	expect((await update({ sessionUpdateAge: 300 })).status).toBe(400);
});

it("applies the verification link mode saved in the dev dashboard", async () => {
	const dashboard = new Hono();
	createDashboardRoutes(dashboard, manager, { auth: { binding: "AUTH_DB" } });
	const save = (verificationLinkSignIn: string) =>
		dashboard.request("/api/auth/settings", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ verificationLinkSignIn }),
		});
	expect((await save("everywhere")).status).toBe(400);
	const saved = await save("same_browser");
	expect(await saved.json()).toMatchObject({
		verificationLinkSignIn: "same_browser",
	});

	const app = createEmulatorAuthRoutes(manager.emulatorDb, {});
	await app.request("http://localhost:4003/signup", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ email: "a@example.com", password: "password123" }),
	});
	const [summary] = listEmulatorEmails(manager.emulatorDb);
	const email = getEmulatorEmail(manager.emulatorDb, summary.id);
	const query = /email\/verify(\?\S+)/.exec(email?.text ?? "")?.[1];
	const opened = await app.request(
		`http://localhost:4003/email/verify${query}`,
	);
	expect(opened.status).toBe(200);
	expect(opened.headers.get("Set-Cookie")).toBeNull();
	expect(await opened.text()).toContain("Verify a@example.com");
});

describe("shared emulator origin policy", () => {
	it("uses the serving host rather than Origin to scope cookies", async () => {
		manager.emulatorDb
			.prepare(
				"UPDATE auth_settings SET cookie_domain = 'myapp.localhost', require_email_verification = 0 WHERE id = 1",
			)
			.run();
		const app = createEmulatorAuthRoutes(manager.emulatorDb, {});
		const response = await app.request("http://localhost:4003/signup", {
			method: "POST",
			headers: {
				Origin: "http://app.myapp.localhost:3000",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ email: "a@example.com", password: "password123" }),
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("Set-Cookie")).not.toContain("Domain=");
	});
	it.each([
		"http://api.myapp.localhost:3001",
		"https://api.myapp.localhost:3000",
		"http://other.localhost:3000",
	])("rejects a nonmatching shared origin %s", async (origin) => {
		manager.emulatorDb
			.prepare(
				"UPDATE auth_settings SET cookie_domain = 'myapp.localhost' WHERE id = 1",
			)
			.run();
		const app = createEmulatorAuthRoutes(manager.emulatorDb, {});
		const response = await app.request(
			"http://localhost:4003/passkey/login/options",
			{
				method: "POST",
				headers: {
					Origin: origin,
					"X-Forwarded-Host": "app.myapp.localhost:3000",
					"Content-Type": "application/json",
				},
				body: "{}",
			},
		);
		expect(response.status).toBe(403);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
	});
});
