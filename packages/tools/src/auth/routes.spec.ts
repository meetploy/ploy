import { pbkdf2Sync } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { createMemoryRateLimiter } from "./rate-limit.js";
import { createAuthRoutes, resolveRedirect } from "./routes.js";
import { PLOY_AUTH_TABLES } from "./schema.js";
import { FLOW_COOKIE, SESSION_COOKIE } from "./tokens.js";

import type { AuthRuntime, AuthSettings, AuthStore } from "./types.js";

function sqliteStore(): AuthStore & { db: DatabaseSync } {
	const db = new DatabaseSync(":memory:");
	return {
		db,
		query: <T>(sql: string, params: unknown[] = []) =>
			Promise.resolve(
				db.prepare(sql).all(...(params as SQLInputValue[])) as T[],
			),
		execute: (sql: string, params: unknown[] = []) => {
			db.prepare(sql).run(...(params as SQLInputValue[]));
			return Promise.resolve();
		},
		exec: (sql: string) => {
			db.exec(sql);
			return Promise.resolve();
		},
	};
}

let scopeCounter = 0;

function setup(
	settings: Partial<AuthSettings> = {},
	overrides: Partial<AuthRuntime> = {},
) {
	const store = sqliteStore();
	const runtime: AuthRuntime = {
		scope: `project-${++scopeCounter}`,
		store,
		tables: PLOY_AUTH_TABLES,
		secret: "test-secret",
		settings: {
			passwordEnabled: true,
			passkeyEnabled: true,
			allowSignups: true,
			requireName: false,
			sessionExpiry: 3600,
			providers: {},
			...settings,
		},
		authBaseUrl: "https://app.example.com/_ploy/auth",
		appOrigin: "https://app.example.com",
		isAllowedAppOrigin: (origin) => origin === "https://app.example.com",
		clientIp: "203.0.113.4",
		secureCookies: true,
		rateLimiter: createMemoryRateLimiter(),
		rpName: "Test App",
		...overrides,
	};
	const app = createAuthRoutes({ resolveRuntime: () => runtime });
	return { app, runtime, store };
}

function cookieValue(response: Response, name: string): string | undefined {
	for (const header of response.headers.getSetCookie()) {
		const [pair] = header.split(";");
		const [key, value] = pair.split("=");
		if (key === name) {
			return value;
		}
	}
	return undefined;
}

function json(body: unknown, headers: Record<string, string> = {}) {
	return {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify(body),
	};
}

describe("password auth", () => {
	it("signs up, reads the session, and signs out", async () => {
		const { app } = setup();
		const signup = await app.request(
			"/signup",
			json({ email: "Ada@Example.com", password: "correct horse" }),
		);
		expect(signup.status).toBe(200);
		const { user } = (await signup.json()) as { user: { email: string } };
		expect(user.email).toBe("ada@example.com");
		const token = cookieValue(signup, SESSION_COOKIE);
		expect(token).toBeTruthy();

		const me = await app.request("/me", {
			headers: { Cookie: `${SESSION_COOKIE}=${token}` },
		});
		expect(me.status).toBe(200);

		await app.request(
			"/signout",
			json({}, { Cookie: `${SESSION_COOKIE}=${token}` }),
		);
		const after = await app.request("/me", {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(after.status).toBe(401);
	});

	it("stores scrypt hashes and rejects wrong passwords", async () => {
		const { app, store } = setup();
		await app.request(
			"/signup",
			json({ email: "a@example.com", password: "password123" }),
		);
		const row = store.db
			.prepare("SELECT password_hash FROM ploy_users")
			.get() as { password_hash: string };
		expect(row.password_hash).toMatch(/^scrypt\$16384\$8\$5\$/);

		const wrong = await app.request(
			"/signin",
			json({ email: "a@example.com", password: "nope-nope" }),
		);
		expect(wrong.status).toBe(401);
		expect(await wrong.json()).toMatchObject({
			error: "Invalid credentials",
			message: "Invalid credentials",
		});
	});

	it("upgrades legacy PBKDF2 hashes on sign-in", async () => {
		const { app, store } = setup();
		await app.request("/config");
		const salt = "00112233445566778899aabbccddeeff";
		const legacy = `${salt}:${pbkdf2Sync("legacy-pass", salt, 100000, 64, "sha512").toString("hex")}`;
		store.db
			.prepare(
				"INSERT INTO ploy_users (id, email, password_hash, created_at, updated_at) VALUES ('u1', 'old@example.com', ?, 'now', 'now')",
			)
			.run(legacy);

		const signin = await app.request(
			"/signin",
			json({ email: "old@example.com", password: "legacy-pass" }),
		);
		expect(signin.status).toBe(200);
		const row = store.db
			.prepare("SELECT password_hash FROM ploy_users WHERE id = 'u1'")
			.get() as { password_hash: string };
		expect(row.password_hash.startsWith("scrypt$")).toBe(true);
	});

	it("honors the password and sign-up toggles", async () => {
		const disabled = setup({ passwordEnabled: false });
		const res = await disabled.app.request(
			"/signin",
			json({ email: "a@example.com", password: "password123" }),
		);
		expect(res.status).toBe(403);

		const closed = setup({ allowSignups: false });
		const signup = await closed.app.request(
			"/signup",
			json({ email: "a@example.com", password: "password123" }),
		);
		expect(signup.status).toBe(403);
	});

	it("requires a name when configured", async () => {
		const { app } = setup({ requireName: true });
		const res = await app.request(
			"/signup",
			json({ email: "a@example.com", password: "password123" }),
		);
		expect(res.status).toBe(400);
	});

	it("rate limits sign-in attempts per email", async () => {
		const { app, runtime } = setup();
		for (let i = 0; i < 10; i++) {
			await runtime.rateLimiter.hit(
				`ploy-auth:${runtime.scope}:signinPerEmail:target@example.com`,
				10,
				900,
			);
		}
		const res = await app.request(
			"/signin",
			json({ email: "Target@Example.com", password: "password123" }),
		);
		expect(res.status).toBe(429);
		expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
		expect(await res.json()).toMatchObject({ code: "rate_limited" });
	});
});

describe("config", () => {
	it("lists enabled methods without exposing secrets", async () => {
		const { app } = setup({
			providers: { github: { clientId: "id", clientSecret: "secret" } },
		});
		const res = await app.request("/config");
		const body = await res.text();
		expect(JSON.parse(body)).toEqual({
			password: true,
			passkey: true,
			allowSignups: true,
			requireName: false,
			providers: [{ id: "github", name: "GitHub" }],
		});
		expect(body).not.toContain("secret");
	});
});

describe("redirects", () => {
	it("never redirects off the app origin", () => {
		const { runtime } = setup();
		expect(resolveRedirect(runtime, "/dashboard")).toBe(
			"https://app.example.com/dashboard",
		);
		expect(resolveRedirect(runtime, "//evil.com")).toBe(
			"https://app.example.com/",
		);
		expect(resolveRedirect(runtime, "https://evil.com/x")).toBe(
			"https://app.example.com/",
		);
		expect(resolveRedirect(runtime, "https://app.example.com/a?b=1")).toBe(
			"https://app.example.com/a?b=1",
		);
	});
});

function idToken(claims: Record<string, unknown>): string {
	const encode = (v: unknown) =>
		Buffer.from(JSON.stringify(v)).toString("base64url");
	return `${encode({ alg: "RS256" })}.${encode(claims)}.sig`;
}

function googleFetch(claims: Record<string, unknown>) {
	return vi.fn<typeof fetch>((input) => {
		const url = typeof input === "string" ? input : input.toString();
		if (url === "https://oauth2.googleapis.com/token") {
			return Promise.resolve(
				Response.json({
					id_token: idToken({
						iss: "https://accounts.google.com",
						aud: "google-client",
						...claims,
					}),
				}),
			);
		}
		return Promise.resolve(new Response("not found", { status: 404 }));
	});
}

async function googleSignIn(
	app: ReturnType<typeof setup>["app"],
	extraCookie = "",
) {
	const start = await app.request("/oauth/google?redirectTo=/welcome");
	expect(start.status).toBe(302);
	const location = new URL(start.headers.get("Location")!);
	expect(location.origin).toBe("https://accounts.google.com");
	expect(location.searchParams.get("redirect_uri")).toBe(
		"https://app.example.com/_ploy/auth/callback/google",
	);
	const flow = cookieValue(start, FLOW_COOKIE);
	const state = location.searchParams.get("state");
	return await app.request(`/callback/google?code=abc&state=${state}`, {
		headers: { Cookie: `${FLOW_COOKIE}=${flow}${extraCookie}` },
	});
}

describe("social sign-in", () => {
	const providers = {
		google: { clientId: "google-client", clientSecret: "google-secret" },
	};

	it("creates a user from a verified Google profile", async () => {
		const fetchMock = googleFetch({
			sub: "g-1",
			email: "new@example.com",
			email_verified: true,
			name: "New User",
		});
		const { app, store } = setup({ providers }, { fetch: fetchMock });
		const callback = await googleSignIn(app);
		expect(callback.status).toBe(302);
		expect(callback.headers.get("Location")).toBe(
			"https://app.example.com/welcome",
		);
		expect(cookieValue(callback, SESSION_COOKIE)).toBeTruthy();
		const user = store.db
			.prepare("SELECT email, email_verified, metadata FROM ploy_users")
			.get() as { email: string; email_verified: number; metadata: string };
		expect(user).toMatchObject({ email: "new@example.com", email_verified: 1 });
		expect(JSON.parse(user.metadata)).toEqual({ name: "New User" });
	});

	it("rejects a callback without the matching state cookie", async () => {
		const { app } = setup({ providers });
		const res = await app.request("/callback/google?code=abc&state=forged");
		expect(res.headers.get("Location")).toBe(
			"https://app.example.com/?ploy_auth_error=invalid_state",
		);
	});

	it("takes over an unverified password account only after wiping its credentials", async () => {
		const fetchMock = googleFetch({
			sub: "g-2",
			email: "victim@example.com",
			email_verified: true,
		});
		const { app, store } = setup({ providers }, { fetch: fetchMock });
		const squatter = await app.request(
			"/signup",
			json({ email: "victim@example.com", password: "attacker-pass" }),
		);
		const squatterToken = cookieValue(squatter, SESSION_COOKIE);

		const callback = await googleSignIn(app);
		expect(callback.headers.get("Location")).toBe(
			"https://app.example.com/welcome",
		);
		expect(
			store.db.prepare("SELECT COUNT(*) AS n FROM ploy_users").get(),
		).toEqual({ n: 1 });

		const signin = await app.request(
			"/signin",
			json({ email: "victim@example.com", password: "attacker-pass" }),
		);
		expect(signin.status).toBe(401);
		const me = await app.request("/me", {
			headers: { Authorization: `Bearer ${squatterToken}` },
		});
		expect(me.status).toBe(401);
	});

	it("refuses to link an unverified provider email to an existing account", async () => {
		const fetchMock = googleFetch({
			sub: "g-3",
			email: "taken@example.com",
			email_verified: false,
		});
		const { app } = setup({ providers }, { fetch: fetchMock });
		await app.request(
			"/signup",
			json({ email: "taken@example.com", password: "password123" }),
		);
		const callback = await googleSignIn(app);
		expect(callback.headers.get("Location")).toBe(
			"https://app.example.com/welcome?ploy_auth_error=account_exists",
		);
	});

	it("lists linked identities and refuses to unlink the last sign-in method", async () => {
		const fetchMock = googleFetch({
			sub: "g-4",
			email: "solo@example.com",
			email_verified: true,
		});
		const { app } = setup({ providers }, { fetch: fetchMock });
		const callback = await googleSignIn(app);
		const cookie = `${SESSION_COOKIE}=${cookieValue(callback, SESSION_COOKIE)}`;

		const list = await app.request("/identities", {
			headers: { Cookie: cookie },
		});
		const { identities } = (await list.json()) as {
			identities: { id: string; provider: string; email: string }[];
		};
		expect(identities).toMatchObject([
			{ provider: "google", email: "solo@example.com" },
		]);

		const unlink = await app.request(`/identities/${identities[0].id}`, {
			method: "DELETE",
			headers: { Cookie: cookie },
		});
		expect(unlink.status).toBe(409);
		expect(await unlink.json()).toMatchObject({ code: "last_sign_in_method" });
	});

	it("unlinks an identity when the user still has a password", async () => {
		const fetchMock = googleFetch({
			sub: "g-5",
			email: "both@example.com",
			email_verified: true,
		});
		const { app } = setup({ providers }, { fetch: fetchMock });
		const signup = await app.request(
			"/signup",
			json({ email: "both@example.com", password: "password123" }),
		);
		const cookie = `${SESSION_COOKIE}=${cookieValue(signup, SESSION_COOKIE)}`;
		await googleSignIn(app, `; ${cookie}`);

		const list = await app.request("/identities", {
			headers: { Cookie: cookie },
		});
		const { identities } = (await list.json()) as {
			identities: { id: string }[];
		};
		expect(identities).toHaveLength(1);
		const unlink = await app.request(`/identities/${identities[0].id}`, {
			method: "DELETE",
			headers: { Cookie: cookie },
		});
		expect(unlink.status).toBe(200);
	});

	it("returns 404 for providers that are not enabled", async () => {
		const { app } = setup();
		const res = await app.request("/oauth/github");
		expect(res.status).toBe(404);
	});
});

describe("passkeys", () => {
	it("requires the request to come from the app origin", async () => {
		const { app } = setup();
		const res = await app.request(
			"/passkey/login/options",
			json({}, { Origin: "https://evil.com" }),
		);
		expect(res.status).toBe(400);
	});

	it("issues discoverable login options bound to the origin's host", async () => {
		const { app } = setup();
		const res = await app.request(
			"/passkey/login/options",
			json({}, { Origin: "https://app.example.com" }),
		);
		expect(res.status).toBe(200);
		const { options } = (await res.json()) as {
			options: { rpId: string; challenge: string };
		};
		expect(options.rpId).toBe("app.example.com");
		expect(cookieValue(res, FLOW_COOKIE)).toBeTruthy();
	});

	it("blocks passkey sign-up for an email that already has an account", async () => {
		const { app } = setup();
		await app.request(
			"/signup",
			json({ email: "a@example.com", password: "password123" }),
		);
		const res = await app.request(
			"/passkey/register/options",
			json({ email: "a@example.com" }, { Origin: "https://app.example.com" }),
		);
		expect(res.status).toBe(409);
	});

	it("rejects verification without a flow cookie", async () => {
		const { app } = setup();
		const res = await app.request(
			"/passkey/login/verify",
			json({ response: { id: "x" } }),
		);
		expect(res.status).toBe(400);
	});

	it("is disabled when the toggle is off", async () => {
		const { app } = setup({ passkeyEnabled: false });
		const res = await app.request(
			"/passkey/login/options",
			json({}, { Origin: "https://app.example.com" }),
		);
		expect(res.status).toBe(403);
	});
});
