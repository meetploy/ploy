import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { createMemoryRateLimiter } from "./rate-limit.js";
import { createAuthRoutes } from "./routes.js";
import { PLOY_AUTH_TABLES } from "./schema.js";

import type { AuthEmailMessage, AuthRuntime } from "./types.js";

let scope = 0;

function setup(challenge: boolean, enforced?: () => Promise<boolean>) {
	const db = new DatabaseSync(":memory:");
	const sent: AuthEmailMessage[] = [];
	const verify = vi.fn((token: string) => Promise.resolve(token === "good"));
	const runtime: AuthRuntime = {
		scope: `challenge-${++scope}`,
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
			passkeyEnabled: false,
			magicLinkEnabled: true,
			emailCodeEnabled: false,
			allowSignups: true,
			requireName: false,
			sessionExpiry: 3600,
			requireEmailVerification: true,
			providers: {},
		},
		authBaseUrl: "https://app.example.com/_ploy/auth",
		appOrigin: "https://app.example.com",
		isAllowedAppOrigin: (origin) => origin === "https://app.example.com",
		clientIp: "203.0.113.1",
		secureCookies: true,
		rateLimiter: createMemoryRateLimiter(),
		rpName: "Acme",
		email: {
			send: (message) => {
				sent.push(message);
				return Promise.resolve();
			},
		},
		humanChallenge: challenge
			? { siteKey: "site-key-1", verify, enforced }
			: null,
	};
	return {
		app: createAuthRoutes({ resolveRuntime: () => runtime }),
		sent,
		verify,
	};
}

const browser = {
	"Content-Type": "application/json",
	Origin: "https://app.example.com",
	"X-Ploy-Auth-Transport": "browser",
};

function post(
	app: ReturnType<typeof setup>["app"],
	path: string,
	body: Record<string, unknown>,
	headers: Record<string, string> = browser,
) {
	return app.request(path, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	});
}

const signup = { email: "new@example.com", password: "correct horse battery" };

describe("human-verification challenge", () => {
	it("is not required while off", async () => {
		const { app, sent } = setup(false);
		const config = (await (await app.request("/config")).json()) as {
			turnstileSiteKey: string | null;
		};
		expect(config.turnstileSiteKey).toBeNull();
		expect((await post(app, "/signup", signup)).status).toBe(200);
		expect(sent).toHaveLength(1);
	});

	it("publishes the site key while on", async () => {
		const { app } = setup(true);
		const config = (await (await app.request("/config")).json()) as {
			turnstileSiteKey: string | null;
		};
		expect(config.turnstileSiteKey).toBe("site-key-1");
	});

	it("refuses a browser sign-up without a passing token", async () => {
		const { app, sent, verify } = setup(true);
		const missing = await post(app, "/signup", signup);
		expect(missing.status).toBe(400);
		expect(await missing.json()).toMatchObject({ code: "challenge_required" });

		const failed = await post(app, "/signup", {
			...signup,
			turnstileToken: "bad",
		});
		expect(failed.status).toBe(400);
		expect(await failed.json()).toMatchObject({ code: "challenge_failed" });
		expect(sent).toHaveLength(0);

		const passed = await post(app, "/signup", {
			...signup,
			turnstileToken: "good",
		});
		expect(passed.status).toBe(200);
		expect(sent).toHaveLength(1);
		expect(verify).toHaveBeenLastCalledWith("good", "203.0.113.1");
	});

	it("lets a frontend without the widget sign up until it is enforced", async () => {
		const { app, sent } = setup(true, () => Promise.resolve(false));
		expect((await post(app, "/signup", signup)).status).toBe(200);
		expect(sent).toHaveLength(1);
		// A token that is sent is still checked.
		const failed = await post(app, "/signup", {
			...signup,
			email: "other@example.com",
			turnstileToken: "bad",
		});
		expect(await failed.json()).toMatchObject({ code: "challenge_failed" });
	});

	it("accepts the widget's own form field", async () => {
		const { app } = setup(true);
		const res = await post(app, "/signup", {
			...signup,
			"cf-turnstile-response": "good",
		});
		expect(res.status).toBe(200);
	});

	it("trusts the app's server code calling through its binding", async () => {
		const { app, sent } = setup(true);
		const res = await post(app, "/signup", signup, {
			"Content-Type": "application/json",
		});
		expect(res.status).toBe(200);
		expect(sent).toHaveLength(1);
	});

	it("guards verification resends and sign-in links", async () => {
		const { app } = setup(true);
		const resend = await post(app, "/email/verify/request", {
			email: "someone@example.com",
		});
		expect(await resend.json()).toMatchObject({ code: "challenge_required" });
		const link = await post(app, "/magic-link", {
			email: "someone@example.com",
		});
		expect(await link.json()).toMatchObject({ code: "challenge_required" });
		const passed = await post(app, "/magic-link", {
			email: "someone@example.com",
			turnstileToken: "good",
		});
		expect(passed.status).toBe(200);
	});

	it("renders the widget on the hosted sign-up page", async () => {
		const on = await setup(true).app.request("/sign-up");
		const csp = on.headers.get("Content-Security-Policy")!;
		expect(csp).toContain("frame-src https://challenges.cloudflare.com");
		expect(csp).toMatch(
			/script-src 'nonce-[^']+' https:\/\/challenges\.cloudflare\.com/,
		);
		const html = await on.text();
		expect(html).toContain('class="cf-turnstile" data-sitekey="site-key-1"');
		expect(html).toContain(
			'src="https://challenges.cloudflare.com/turnstile/v0/api.js"',
		);

		const off = await setup(false).app.request("/sign-up");
		expect(off.headers.get("Content-Security-Policy")).not.toContain(
			"challenges.cloudflare.com",
		);
		const plain = await off.text();
		expect(plain).not.toContain('class="cf-turnstile"');
		expect(plain).not.toContain("turnstile/v0/api.js");
	});
});
