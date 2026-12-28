import { pbkdf2Sync, scryptSync } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import * as webauthn from "@simplewebauthn/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runAuthHook } from "@meetploy/shared";

import { cookieDomainError } from "./cookie-domain.js";
import { createAuthHooks } from "./hooks.js";
import { normalizeImportedPasswordHash } from "./password.js";
import {
	checkAuthEmailRateLimit,
	createMemoryRateLimiter,
} from "./rate-limit.js";
import {
	createAuthRoutes,
	listAuthUsersForAdmin,
	markEmailVerifiedAsAdmin,
	resolveOAuthUser,
	resolveRedirect,
	sendVerificationEmailAsAdmin,
} from "./routes.js";
import { PLOY_AUTH_TABLES } from "./schema.js";
import {
	FLOW_COOKIE,
	hashToken,
	SESSION_COOKIE,
	createSessionToken,
	MAX_SESSION_LIFETIME,
	PENDING_VERIFICATION_COOKIE,
	SESSION_CACHE_COOKIE,
	SESSION_FRESH_COOKIE,
	verifySessionToken,
} from "./tokens.js";

import type { CookieDomainCoverage } from "./cookie-domain.js";
import type {
	AuthEmailMessage,
	AuthRuntime,
	AuthSettings,
	AuthStore,
	SignInAttempt,
	StoredUser,
} from "./types.js";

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
			magicLinkEnabled: false,
			emailCodeEnabled: false,
			allowSignups: true,
			requireName: false,
			sessionExpiry: 3600,
			requireEmailVerification: false,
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
	for (const header of response.headers.getSetCookie().reverse()) {
		const [pair] = header.split(";");
		const [key, value] = pair.split("=");
		if (key === name && value) {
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

	it("rate limits sign-in attempts per email without storing who tried", async () => {
		const keys: string[] = [];
		const limiter = createMemoryRateLimiter();
		const { app } = setup(
			{},
			{
				rateLimiter: {
					hit: (key, limit, windowSeconds) => {
						keys.push(key);
						return limiter.hit(key, limit, windowSeconds);
					},
				},
			},
		);
		for (let i = 0; i < 10; i++) {
			await app.request(
				"/signin",
				json({ email: "target@example.com", password: "password123" }),
			);
		}
		const res = await app.request(
			"/signin",
			json({ email: "Target@Example.com", password: "password123" }),
		);
		expect(res.status).toBe(429);
		expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
		expect(await res.json()).toMatchObject({ code: "rate_limited" });
		expect(keys.some((key) => key.includes(":signinPerEmail:"))).toBe(true);
		expect(keys.join()).not.toContain("target@example.com");
		expect(keys.some((key) => key.includes(":credentialPerIp:"))).toBe(true);
		expect(keys.join()).not.toContain("203.0.113.4");
	});
});

describe("sign-in attempt reporting", () => {
	const PASSWORD = "password123";

	afterEach(() => {
		vi.useRealTimers();
	});

	function observed(
		settings: Partial<AuthSettings> = {},
		overrides: Partial<AuthRuntime> = {},
	) {
		const attempts: SignInAttempt[] = [];
		const context = setup(settings, {
			onSignInAttempt: (attempt) => attempts.push(attempt),
			...overrides,
		});
		return { ...context, attempts };
	}

	it("tells successes, wrong passwords, unknown emails and refusals apart", async () => {
		const { app, attempts, runtime } = observed();
		await app.request(
			"/signup",
			json({ email: "a@example.com", password: PASSWORD }),
		);
		const signin = (email: string, password: string) =>
			app.request("/signin", json({ email, password }));
		await signin("A@example.com", PASSWORD);
		await signin("a@example.com", "wrong-password");
		await signin("nobody@example.com", PASSWORD);
		runtime.hooks = {
			before: () => Promise.resolve({ allow: false, message: null }),
			after: () => Promise.resolve(),
		};
		await signin("a@example.com", PASSWORD);
		runtime.rateLimiter = {
			hit: () => Promise.resolve({ allowed: false, retryAfter: 5 }),
		};
		await signin("a@example.com", PASSWORD);
		expect(attempts.map(({ result, email }) => [result, email])).toEqual([
			["success", "a@example.com"],
			["wrong_password", "a@example.com"],
			["unknown_email", "nobody@example.com"],
			["refused", "a@example.com"],
			["refused", null],
		]);
	});

	it("skips requests that never became an attempt", async () => {
		const { app, attempts } = observed();
		const res = await app.request("/signin", json({ email: "a@example.com" }));
		expect(res.status).toBe(400);
		expect(attempts).toEqual([]);
	});

	it("marks only proxied requests as seen by the edge", async () => {
		const { app, attempts } = observed();
		const body = {
			email: "a@example.com",
			password: PASSWORD,
			clientIp: "198.51.100.7",
		};
		await app.request("/signin", json(body));
		await app.request(
			"/signin",
			json(body, { "X-Ploy-Auth-Transport": "browser" }),
		);
		expect(attempts).toEqual([
			expect.objectContaining({ clientIp: "198.51.100.7", seenByEdge: false }),
			expect.objectContaining({ clientIp: "203.0.113.4", seenByEdge: true }),
		]);
	});

	it("leaves the address out for a project without request logs", async () => {
		const { app, attempts } = observed({}, { anonymous: true });
		const body = { email: "a@example.com", password: PASSWORD };
		await app.request(
			"/signin",
			json(body, { "X-Ploy-Auth-Transport": "browser" }),
		);
		await app.request("/signin", json({ ...body, clientIp: "198.51.100.7" }));
		expect(attempts.map(({ result, clientIp }) => [result, clientIp])).toEqual([
			["unknown_email", null],
			["unknown_email", null],
		]);
	});

	it("answers an attack exactly as without reporting", async () => {
		// Retry-After counts down, so a slow run must not change it.
		vi.useFakeTimers({ toFake: ["Date"] });
		async function replay(onSignInAttempt?: AuthRuntime["onSignInAttempt"]) {
			const { app, runtime } = setup({}, { onSignInAttempt });
			await app.request(
				"/signup",
				json({ email: "user-0@example.com", password: PASSWORD }),
			);
			const answers: unknown[] = [];
			const guess = async (email: string, clientIp: string) => {
				runtime.clientIp = clientIp;
				const res = await app.request(
					"/signin",
					json({ email, password: "guessed-password" }),
				);
				answers.push([res.status, [...res.headers], await res.text()]);
			};
			// One guess per address, then one email until its limit refuses.
			for (let i = 0; i < 8; i++) {
				await guess(`user-${String(i % 4)}@example.com`, `198.51.100.${i}`);
			}
			for (let i = 0; i < 9; i++) {
				await guess("user-0@example.com", "203.0.113.9");
			}
			return answers;
		}
		const plain = await replay();
		expect(plain).toHaveLength(17);
		expect(plain.at(-1)).toContain(429);
		const attempts: SignInAttempt[] = [];
		expect(await replay((attempt) => attempts.push(attempt))).toEqual(plain);
		expect(attempts).toHaveLength(17);
		expect(new Set(attempts.map(({ result }) => result))).toEqual(
			new Set(["wrong_password", "unknown_email", "refused"]),
		);
		expect(
			await replay(() => {
				throw new Error("counter broke");
			}),
		).toEqual(plain);
	}, 90_000);
});

/** Run `action` once, right before the first statement matching `pattern`. */
function interruptBefore(
	store: AuthStore,
	pattern: RegExp,
	action: () => Promise<void>,
) {
	const execute = store.execute;
	const state = { fired: false };
	store.execute = async (sql, params) => {
		if (!state.fired && pattern.test(sql)) {
			state.fired = true;
			await action();
		}
		await execute(sql, params);
	};
	return state;
}

describe("password sign-in overtaken by a password reset or change", () => {
	const EMAIL = "ada@example.com";
	const OLD = "password123";
	const NEW = "brand-new-password";
	const SESSION_INSERT = /INSERT INTO ploy_sessions/;
	const HASH_UPGRADE =
		/UPDATE ploy_users SET password_hash = \?, updated_at = \?/;

	async function account({ legacyHash = false, verified = true } = {}) {
		const context = withInbox();
		const { app, store, inbox } = context;
		const signup = await app.request("/signup", signupBody(EMAIL, OLD));
		if (verified) {
			store.db.prepare("UPDATE ploy_users SET email_verified = 1").run();
		}
		if (legacyHash) {
			const salt = "00112233445566778899aabbccddeeff";
			store.db
				.prepare("UPDATE ploy_users SET password_hash = ?")
				.run(
					`${salt}:${pbkdf2Sync(OLD, salt, 100000, 64, "sha512").toString("hex")}`,
				);
		}
		await app.request("/password/forgot", json({ email: EMAIL }));
		const token = linkIn(inbox.at(-1)).searchParams.get("token");
		return {
			...context,
			cookie: `${SESSION_COOKIE}=${cookieValue(signup, SESSION_COOKIE)}`,
			signin: (password: string, transport?: "token") =>
				app.request("/signin", json({ email: EMAIL, password, transport })),
			reset: async () => {
				const res = await app.request(
					"/password/reset",
					json({ token, password: NEW }),
				);
				expect(res.status).toBe(200);
			},
			liveSessions: () =>
				store.db
					.prepare("SELECT id FROM ploy_sessions WHERE revoked = 0")
					.all(),
		};
	}

	async function answer(response: Response) {
		return {
			status: response.status,
			headers: [...response.headers],
			body: await response.text(),
		};
	}

	for (const [name, transport] of [
		["browser", undefined],
		["native", "token"],
	] as const) {
		for (const verified of [true, false]) {
			it(`gives a ${name} sign-in no session when a reset lands before the insert (${verified ? "verified" : "unverified"} email)`, async () => {
				const { store, signin, reset, liveSessions } = await account({
					verified,
				});
				const wrong = await answer(await signin("wrong-password", transport));
				const interrupted = interruptBefore(store, SESSION_INSERT, reset);
				const late = await answer(await signin(OLD, transport));
				expect(interrupted.fired).toBe(true);
				expect(liveSessions()).toEqual([]);
				expect(late).toEqual(wrong);
				expect(late.status).toBe(401);
				expect((await signin(NEW, transport)).status).toBe(200);
			});
		}

		it(`gives a ${name} sign-in no session when a change lands before the insert`, async () => {
			const { app, store, cookie, signin, liveSessions } = await account();
			interruptBefore(store, SESSION_INSERT, async () => {
				const res = await app.request(
					"/password/change",
					json({ currentPassword: OLD, newPassword: NEW }, { Cookie: cookie }),
				);
				expect(res.status).toBe(200);
			});
			expect((await signin(OLD, transport)).status).toBe(401);
			// Only the session that changed the password stays.
			expect(liveSessions()).toHaveLength(1);
		});

		it(`keeps the reset password when a ${name} sign-in upgrades an old hash`, async () => {
			const { store, signin, reset, liveSessions } = await account({
				legacyHash: true,
			});
			const wrong = await answer(await signin("wrong-password", transport));
			const interrupted = interruptBefore(store, HASH_UPGRADE, reset);
			const late = await answer(await signin(OLD, transport));
			expect(interrupted.fired).toBe(true);
			expect(liveSessions()).toEqual([]);
			expect(late).toEqual(wrong);
			expect((await signin(OLD, transport)).status).toBe(401);
			expect((await signin(NEW, transport)).status).toBe(200);
		});
	}

	it("signs both in when two sign-ins upgrade the same old hash", async () => {
		const { store, signin, liveSessions } = await account({ legacyHash: true });
		const before = liveSessions().length;
		let first: Response | undefined;
		interruptBefore(store, HASH_UPGRADE, async () => {
			first = await signin(OLD);
		});
		expect((await signin(OLD)).status).toBe(200);
		expect(first?.status).toBe(200);
		expect(liveSessions()).toHaveLength(before + 2);
	});

	it("does not sign in from the verification link with a password replaced while it opens", async () => {
		const { app, store, inbox } = withInbox({ requireEmailVerification: true });
		const signup = await app.request("/signup", signupBody(EMAIL, OLD));
		const pending = signup.headers.getSetCookie()[0].split(";")[0];
		const link = linkIn(inbox.at(-1));
		store.db.prepare("UPDATE ploy_users SET email_verified = 1").run();
		const query = store.query;
		let reads = 0;
		store.query = async <T>(sql: string, params?: unknown[]) => {
			if (/FROM ploy_users WHERE id = \?/.test(sql) && ++reads === 2) {
				store.db.prepare("UPDATE ploy_users SET password_hash = 'other'").run();
			}
			return await query<T>(sql, params);
		};
		const res = await app.request(routeOf(link), {
			headers: { Cookie: pending },
		});
		expect(reads).toBeGreaterThanOrEqual(2);
		expect(res.status).toBe(302);
		expect(cookieValue(res, SESSION_COOKIE)).toBeUndefined();
	});

	it("does not continue a pending verification with a replaced password", async () => {
		const { app, store } = withInbox({ requireEmailVerification: true });
		const signup = await app.request("/signup", signupBody(EMAIL, OLD));
		const pending = signup.headers.getSetCookie()[0].split(";")[0];
		store.db.prepare("UPDATE ploy_users SET email_verified = 1").run();
		const interrupted = interruptBefore(store, SESSION_INSERT, () => {
			store.db.prepare("UPDATE ploy_users SET password_hash = 'other'").run();
			return Promise.resolve();
		});
		const res = await app.request(
			"/email/verify/continue",
			json({}, { Cookie: pending }),
		);
		expect(interrupted.fired).toBe(true);
		expect(res.status).toBe(401);
		expect(cookieValue(res, SESSION_COOKIE)).toBeUndefined();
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
			emailVerificationRequired: false,
			passwordResetEnabled: false,
			magicLink: false,
			emailCode: false,
			providers: [{ id: "github", name: "GitHub" }],
			turnstileSiteKey: null,
		});
		expect(body).not.toContain("secret");
	});

	it("reports email features only when a sender exists", async () => {
		const withSender = withInbox({
			requireEmailVerification: true,
			magicLinkEnabled: true,
		});
		expect(
			await (await withSender.app.request("/config")).json(),
		).toMatchObject({
			emailVerificationRequired: true,
			passwordResetEnabled: true,
			magicLink: true,
		});
		const noSender = setup({
			requireEmailVerification: true,
			magicLinkEnabled: true,
		});
		expect(await (await noSender.app.request("/config")).json()).toMatchObject({
			emailVerificationRequired: false,
			passwordResetEnabled: false,
			magicLink: false,
		});
	});
});

function withInbox(
	settings: Partial<AuthSettings> = {},
	overrides: Partial<AuthRuntime> = {},
) {
	const inbox: AuthEmailMessage[] = [];
	const context = setup(settings, {
		email: {
			send: (message) => {
				inbox.push(message);
				return Promise.resolve();
			},
		},
		...overrides,
	});
	return { ...context, inbox };
}

function linkIn(message: AuthEmailMessage | undefined): URL {
	const match = /https:\/\/\S+/.exec(message?.text ?? "");
	if (!match) {
		throw new Error("no link in email");
	}
	return new URL(match[0]);
}

/** The route path relative to the auth base, e.g. `/email/verify?token=`. */
function routeOf(url: URL): string {
	return `${url.pathname.replace(/^\/_ploy\/auth/, "")}${url.search}`;
}

function travel(seconds: number) {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(Date.now() + seconds * 1000);
}

const signupBody = (email: string, password = "password123") =>
	json({ email, password, redirect: "/welcome" });

describe("email verification", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("emails a verification link after sign-up that marks the address verified", async () => {
		const { app, inbox, store } = withInbox();
		const signup = await app.request("/signup", signupBody("ada@example.com"));
		expect(signup.status).toBe(200);
		expect(cookieValue(signup, SESSION_COOKIE)).toBeTruthy();
		expect(inbox).toHaveLength(1);
		expect(inbox[0]).toMatchObject({
			to: "ada@example.com",
			subject: "Verify your email for Test App",
		});
		const link = linkIn(inbox[0]);
		expect(link.pathname).toBe("/_ploy/auth/email/verify");
		expect(inbox[0].html).toContain("Verify email");

		const verify = await app.request(routeOf(link));
		expect(verify.status).toBe(302);
		expect(verify.headers.get("Location")).toBe(
			"https://app.example.com/welcome?ploy_auth_status=email_verified",
		);
		expect(
			store.db.prepare("SELECT email_verified FROM ploy_users").get(),
		).toEqual({ email_verified: 1 });
	});

	it("escapes the app name and links in emails", async () => {
		const { app, inbox } = withInbox({}, { rpName: '<img src=x onerror="1">' });
		await app.request("/signup", signupBody("a@example.com"));
		expect(inbox[0].html).not.toContain("<img src=x");
		expect(inbox[0].html).toContain("&lt;img src=x");
	});

	it("does not fail sign-up when the email cannot be sent", async () => {
		const onEmailError = vi.fn();
		const { app } = setup(
			{},
			{
				email: { send: () => Promise.reject(new Error("quota exceeded")) },
				onEmailError,
			},
		);
		const signup = await app.request("/signup", signupBody("a@example.com"));
		expect(signup.status).toBe(200);
		expect(onEmailError).toHaveBeenCalledWith(
			expect.any(Error),
			"verify_email",
		);
	});

	it("rejects tampered and expired verification links", async () => {
		const { app, inbox } = withInbox();
		await app.request("/signup", signupBody("a@example.com"));
		const link = linkIn(inbox[0]);
		const token = link.searchParams.get("token")!;

		link.searchParams.set("token", `${token.slice(0, -2)}xx`);
		const tampered = await app.request(routeOf(link));
		expect(tampered.headers.get("Location")).toBe(
			"https://app.example.com/welcome?ploy_auth_error=invalid_token",
		);

		link.searchParams.set("token", token);
		travel(25 * 60 * 60);
		const expired = await app.request(routeOf(link));
		expect(expired.headers.get("Location")).toContain(
			"ploy_auth_error=invalid_token",
		);
	});

	it("never redirects a verification link off the app origin", async () => {
		const { app, inbox } = withInbox();
		await app.request("/signup", signupBody("a@example.com"));
		const link = linkIn(inbox[0]);
		link.searchParams.set("redirect", "https://evil.com/");
		const res = await app.request(routeOf(link));
		expect(res.headers.get("Location")).toBe(
			"https://app.example.com/?ploy_auth_status=email_verified",
		);
	});

	it("resends only to existing unverified users without revealing accounts", async () => {
		const { app, inbox } = withInbox();
		await app.request("/signup", signupBody("a@example.com"));
		inbox.length = 0;

		const unknown = await app.request(
			"/email/verify/request",
			json({ email: "nobody@example.com" }),
		);
		const known = await app.request(
			"/email/verify/request",
			json({ email: "A@example.com" }),
		);
		expect(unknown.status).toBe(200);
		expect(known.status).toBe(200);
		expect(await unknown.json()).toEqual(await known.json());
		expect(inbox.map((m) => m.to)).toEqual(["a@example.com"]);

		await app.request(routeOf(linkIn(inbox[0])));
		travel(15 * 60);
		const verified = await app.request(
			"/email/verify/request",
			json({ email: "a@example.com" }),
		);
		expect(verified.status).toBe(200);
		expect(inbox).toHaveLength(1);
	});

	it("rate limits emails per address", async () => {
		const { app } = withInbox();
		for (let i = 0; i < 3; i++) {
			const res = await app.request(
				"/email/verify/request",
				json({ email: "target@example.com" }),
			);
			expect(res.status).toBe(200);
		}
		const limited = await app.request(
			"/email/verify/request",
			json({ email: "target@example.com" }),
		);
		expect(limited.status).toBe(429);
		expect(await limited.json()).toMatchObject({ code: "rate_limited" });
	});

	it("is unavailable without a sender", async () => {
		const { app } = setup();
		const res = await app.request(
			"/email/verify/request",
			json({ email: "a@example.com" }),
		);
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: "email_unavailable" });
	});
});

describe("required email verification", () => {
	it("withholds the session until the email is verified", async () => {
		const { app, inbox } = withInbox({ requireEmailVerification: true });
		const signup = await app.request("/signup", signupBody("a@example.com"));
		expect(signup.status).toBe(200);
		expect(await signup.json()).toMatchObject({
			emailVerificationRequired: true,
			user: { emailVerified: false },
		});
		expect(cookieValue(signup, SESSION_COOKIE)).toBeUndefined();

		const blocked = await app.request(
			"/signin",
			json({ email: "a@example.com", password: "password123" }),
		);
		expect(blocked.status).toBe(403);
		expect(await blocked.json()).toMatchObject({ code: "email_not_verified" });
		expect(cookieValue(blocked, SESSION_COOKIE)).toBeUndefined();

		const wrong = await app.request(
			"/signin",
			json({ email: "a@example.com", password: "wrong-password" }),
		);
		expect(wrong.status).toBe(401);

		await app.request(routeOf(linkIn(inbox[0])));
		const signin = await app.request(
			"/signin",
			json({ email: "a@example.com", password: "password123" }),
		);
		expect(signin.status).toBe(200);
		expect(cookieValue(signin, SESSION_COOKIE)).toBeTruthy();
	});

	describe("a refused sign-in that renews an older password hash", () => {
		const signInBody = json({
			email: "a@example.com",
			password: "password123",
		});

		async function legacyAccount() {
			const context = withInbox({ requireEmailVerification: true });
			await context.app.request("/signup", signupBody("a@example.com"));
			const legacy = `salt:${pbkdf2Sync("password123", "salt", 100000, 64, "sha512").toString("hex")}`;
			context.store.db
				.prepare("UPDATE ploy_users SET password_hash = ?")
				.run(legacy);
			return { ...context, link: routeOf(linkIn(context.inbox[0])) };
		}

		async function refusedSignIn({
			app,
		}: Awaited<ReturnType<typeof legacyAccount>>) {
			const refused = await app.request("/signin", signInBody);
			expect(refused.status).toBe(403);
			expect(cookieValue(refused, SESSION_COOKIE)).toBeUndefined();
			const pending = cookieValue(refused, PENDING_VERIFICATION_COOKIE);
			expect(pending).toBeTruthy();
			return { Cookie: `${PENDING_VERIFICATION_COOKIE}=${pending}` };
		}

		it("signs that browser in once the email is verified elsewhere", async () => {
			const context = await legacyAccount();
			const headers = await refusedSignIn(context);
			expect(
				context.store.db.prepare("SELECT password_hash FROM ploy_users").get(),
			).toEqual({ password_hash: expect.stringMatching(/^scrypt\$/) });
			await context.app.request(context.link);

			const waiting = await context.app.request("/email/verify/continue", {
				method: "POST",
				headers,
			});
			expect(waiting.status).toBe(200);
			expect(cookieValue(waiting, SESSION_COOKIE)).toBeTruthy();

			const opened = await context.app.request(context.link, { headers });
			expect(cookieValue(opened, SESSION_COOKIE)).toBeTruthy();
		});

		it("does not sign in when the password changed in between", async () => {
			const context = await legacyAccount();
			const { store } = context;
			const { execute } = store;
			store.execute = async (sql, params) => {
				if (sql.includes("SET password_hash = ?, updated_at")) {
					store.db
						.prepare("UPDATE ploy_users SET password_hash = 'changed'")
						.run();
				}
				await execute(sql, params);
			};
			const late = await context.app.request("/signin", signInBody);
			expect(late.status).toBe(401);
			expect(await late.json()).toMatchObject({ code: "invalid_credentials" });
			expect(late.headers.getSetCookie()).toEqual([]);
			expect(
				store.db.prepare("SELECT password_hash FROM ploy_users").get(),
			).toEqual({ password_hash: "changed" });
		});
	});

	it("is not enforced while email is not configured", async () => {
		const { app } = setup({ requireEmailVerification: true });
		const signup = await app.request("/signup", signupBody("a@example.com"));
		expect(cookieValue(signup, SESSION_COOKIE)).toBeTruthy();
		const signin = await app.request(
			"/signin",
			json({ email: "a@example.com", password: "password123" }),
		);
		expect(signin.status).toBe(200);
	});
});

describe("signing in from the email verification link", () => {
	const PENDING_REQUEST =
		"/oauth/authorize?client_id=web&redirect_uri=https%3A%2F%2Fweb.example.com%2F&code_challenge=abc&state=s-1";
	const RESUMED = `https://app.example.com${PENDING_REQUEST}`;
	const VERIFIED = `${RESUMED}&ploy_auth_status=email_verified`;

	afterEach(() => {
		vi.useRealTimers();
	});

	/** A browser with its own cookie jar. */
	function openBrowser(app: ReturnType<typeof setup>["app"]) {
		const jar = new Map<string, string>();
		const request = async (path: string, init: RequestInit = {}) => {
			const headers = new Headers(init.headers);
			headers.set(
				"Cookie",
				[...jar].map(([name, value]) => `${name}=${value}`).join("; "),
			);
			const response = await app.request(path, { ...init, headers });
			for (const header of response.headers.getSetCookie()) {
				const [name, value] = header.split(";")[0].split("=");
				if (value && !/max-age=0(;|$)/i.test(header)) {
					jar.set(name, value);
				} else {
					jar.delete(name);
				}
			}
			return response;
		};
		return {
			request,
			session: () => jar.get(SESSION_COOKIE),
			open: async (link: URL) =>
				(await request(routeOf(link))).headers.get("Location"),
		};
	}

	/** Where a hosted page sends the browser. */
	function pageTarget(html: string): string {
		const config = /id="ploy-auth-config">(.*?)<\/script>/.exec(html);
		return (JSON.parse(config?.[1] ?? "{}") as { redirectTo: string })
			.redirectTo;
	}

	/** Sign up on the hosted page while an authorize request is pending. */
	async function signUp(
		settings: Partial<AuthSettings> = {},
		overrides: Partial<AuthRuntime> = {},
		returnTo = PENDING_REQUEST,
	) {
		const events: { name: string; method?: string }[] = [];
		const context = withInbox(
			{ requireEmailVerification: true, ...settings },
			{
				hooks: {
					before: () => Promise.resolve({ allow: true, message: null }),
					after: (name, event) => {
						events.push({
							name,
							method: (event as { method?: string }).method,
						});
						return Promise.resolve();
					},
				},
				...overrides,
			},
		);
		const browser = openBrowser(context.app);
		const page = await browser.request(
			`/sign-up?redirectTo=${encodeURIComponent(returnTo)}`,
		);
		const redirectTo = pageTarget(await page.text());
		const signup = await browser.request(
			"/signup",
			json({
				email: "a@example.com",
				password: "password123",
				redirect: redirectTo,
			}),
		);
		expect(await signup.json()).toMatchObject({
			emailVerificationRequired: true,
		});
		expect(browser.session()).toBeUndefined();
		return { ...context, browser, events, link: linkIn(context.inbox[0]) };
	}

	it("signs the sign-up browser in and resumes the pending request", async () => {
		const { app, browser, events, link } = await signUp();

		expect(await browser.open(link)).toBe(VERIFIED);
		expect(await (await browser.request("/me")).json()).toMatchObject({
			user: { email: "a@example.com", emailVerified: true },
		});
		expect(events).toEqual([
			{ name: "afterSignUp", method: "password" },
			{ name: "afterEmailVerified", method: undefined },
			{ name: "afterSignIn", method: "password" },
		]);

		// The app's own authorize endpoint turns the browser session into a
		// token pair and ends it.
		const bearer = (token = "") => ({
			headers: { Authorization: `Bearer ${token}` },
		});
		const token = browser.session();
		const { user } = (await (
			await app.request("/me", bearer(token))
		).json()) as {
			user: { id: string };
		};
		const issued = await app.request("/sessions", json({ userId: user.id }));
		const { session } = (await issued.json()) as {
			session: { accessToken: string };
		};
		await app.request("/token/revoke", json({ token }));
		expect((await app.request("/me", bearer(token))).status).toBe(401);
		expect((await app.request("/me", bearer(session.accessToken))).status).toBe(
			200,
		);
	});

	it("still signs the sign-up browser in after a mail scanner opened the link", async () => {
		const { app, browser, events, link } = await signUp();
		await app.request(routeOf(link));

		expect(await browser.open(link)).toBe(VERIFIED);
		expect((await browser.request("/me")).status).toBe(200);
		expect(
			events.filter(({ name }) => name === "afterEmailVerified"),
		).toHaveLength(1);
	});

	it("starts no second session when the link is opened again", async () => {
		const { browser, events, link } = await signUp();
		await browser.open(link);
		const session = browser.session();

		expect(await browser.open(link)).toBe(VERIFIED);
		expect(browser.session()).toBe(session);
		expect(events.filter(({ name }) => name === "afterSignIn")).toHaveLength(1);
	});

	it("only reports the address as verified in another browser afterwards", async () => {
		const { app, browser, link } = await signUp();
		await browser.open(link);

		const other = openBrowser(app);
		expect(await other.open(link)).toBe(VERIFIED);
		expect(other.session()).toBeUndefined();
	});

	it("keeps the pending request but signs nobody in from an expired link", async () => {
		const { browser, link, store } = await signUp();
		travel(25 * 60 * 60);

		expect(await browser.open(link)).toBe(
			`${RESUMED}&ploy_auth_error=invalid_token`,
		);
		expect(browser.session()).toBeUndefined();
		expect(
			store.db.prepare("SELECT email_verified FROM ploy_users").get(),
		).toEqual({ email_verified: 0 });
	});

	it("never follows a tampered return address off the app origin", async () => {
		for (const address of [
			"https://evil.example/",
			"//evil.example/",
			"/\\evil.example/",
			"https://app.example.com@evil.example/",
		]) {
			const { browser, link } = await signUp();
			link.searchParams.set("redirect", address);
			expect(await browser.open(link)).toBe(
				"https://app.example.com/?ploy_auth_status=email_verified",
			);
		}
	});

	it("lets the waiting sign-up browser continue once verified elsewhere", async () => {
		const { app, browser, link } = await signUp();
		const resume = (from: typeof browser) =>
			from.request("/email/verify/continue", json({}));

		const early = await resume(browser);
		expect(early.status).toBe(403);
		expect(await early.json()).toMatchObject({ code: "email_not_verified" });

		await app.request(routeOf(link));
		const stranger = await resume(openBrowser(app));
		expect(stranger.status).toBe(401);
		expect(await stranger.json()).toMatchObject({
			code: "no_pending_verification",
		});
		expect((await resume(browser)).status).toBe(200);
		expect((await browser.request("/me")).status).toBe(200);
	});

	it("signs in any browser that verifies the address by default", async () => {
		for (const settings of [{}, { verificationLinkSameBrowser: false }]) {
			const { app, link } = await signUp(settings);
			const other = openBrowser(app);
			expect(await other.open(link)).toBe(VERIFIED);
			expect(other.session()).toBeTruthy();
		}
	});

	describe("only in the browser that signed up", () => {
		const signUpHere = (
			overrides: Partial<AuthRuntime> = {},
			returnTo?: string,
		) => signUp({ verificationLinkSameBrowser: true }, overrides, returnTo);
		const verified = (store: ReturnType<typeof sqliteStore>) =>
			(
				store.db
					.prepare("SELECT email_verified AS n FROM ploy_users")
					.get() as {
					n: number;
				}
			).n === 1;
		const confirmation = (link: URL, headers: Record<string, string> = {}) => ({
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Origin: "https://app.example.com",
				...headers,
			},
			body: link.searchParams.toString(),
		});

		it("signs the sign-up browser in and resumes the pending request", async () => {
			const { browser, events, link } = await signUpHere();
			expect(await browser.open(link)).toBe(VERIFIED);
			expect((await browser.request("/me")).status).toBe(200);
			expect(events.map(({ name }) => name)).toEqual([
				"afterSignUp",
				"afterEmailVerified",
				"afterSignIn",
			]);
		});

		it("changes nothing when a scanner opens the link before the user", async () => {
			const { app, browser, events, link, store } = await signUpHere();
			for (let i = 0; i < 2; i++) {
				const opened = await app.request(routeOf(link));
				expect(opened.status).toBe(200);
				expect(opened.headers.getSetCookie()).toEqual([]);
				expect(await opened.text()).toContain("Verify a@example.com");
			}
			expect(verified(store)).toBe(false);
			expect(
				store.db.prepare("SELECT COUNT(*) AS n FROM ploy_sessions").get(),
			).toEqual({ n: 0 });
			expect(events.map(({ name }) => name)).toEqual(["afterSignUp"]);

			expect(await browser.open(link)).toBe(VERIFIED);
			expect((await browser.request("/me")).status).toBe(200);
		});

		it("verifies on a click in another browser without signing in", async () => {
			const { app, browser, events, link, store } = await signUpHere();
			const other = openBrowser(app);
			for (let i = 0; i < 2; i++) {
				const res = await other.request("/email/verify", confirmation(link));
				expect(res.status).toBe(200);
				expect(pageTarget(await res.text())).toBe(VERIFIED);
			}
			expect(await other.open(link)).toBe(VERIFIED);
			expect(verified(store)).toBe(true);
			expect(other.session()).toBeUndefined();
			expect(events.map(({ name }) => name)).toEqual([
				"afterSignUp",
				"afterEmailVerified",
			]);

			await other.request(
				"/signin",
				json({ email: "a@example.com", password: "password123" }),
			);
			expect(other.session()).toBeTruthy();
			expect(await browser.open(link)).toBe(VERIFIED);
			expect(browser.session()).toBeTruthy();
		});

		it("does not trust another account's sign-up browser", async () => {
			const { app, inbox, link, store } = await signUpHere();
			const other = openBrowser(app);
			await other.request("/signup", signupBody("b@example.com"));
			expect(inbox).toHaveLength(2);
			expect(await other.open(link)).toBeNull();
			expect(other.session()).toBeUndefined();
			expect(
				store.db
					.prepare("SELECT SUM(email_verified) AS n FROM ploy_users")
					.get(),
			).toEqual({ n: 0 });
		});

		it("refuses expired, tampered and cross-site confirmations", async () => {
			const { app, link, store } = await signUpHere();
			const crossSite = await app.request(
				"/email/verify",
				confirmation(link, { Origin: "https://evil.example" }),
			);
			expect(crossSite.status).toBe(403);

			const forged = new URL(link);
			forged.searchParams.set("token", `${link.searchParams.get("token")}x`);
			const tampered = await app.request("/email/verify", confirmation(forged));
			expect(pageTarget(await tampered.text())).toBe(
				`${RESUMED}&ploy_auth_error=invalid_token`,
			);

			travel(25 * 60 * 60);
			const expired = await app.request("/email/verify", confirmation(link));
			expect(pageTarget(await expired.text())).toBe(
				`${RESUMED}&ploy_auth_error=invalid_token`,
			);
			expect(verified(store)).toBe(false);
		});

		it("never sends a confirmation off the app origin", async () => {
			const { app, link } = await signUpHere();
			link.searchParams.set("redirect", "https://evil.example/");
			const page = await (await app.request(routeOf(link))).text();
			expect(page).not.toContain("evil.example");
			const res = await app.request("/email/verify", confirmation(link));
			expect(pageTarget(await res.text())).toBe(
				"https://app.example.com/?ploy_auth_status=email_verified",
			);
		});

		it("returns to an app on another origin without a form redirect", async () => {
			const auth = "https://auth.example.com";
			const { app, browser, link, store } = await signUpHere(
				{
					authBaseUrl: `${auth}/_ploy/auth`,
					appOrigin: auth,
					cookieDomain: "example.com",
					isAllowedAppOrigin: (origin) =>
						[auth, "https://app.example.com"].includes(origin),
				},
				RESUMED,
			);
			expect(link.origin).toBe(auth);

			const page = await app.request(routeOf(link));
			const res = await app.request(
				"/email/verify",
				confirmation(link, { Origin: auth }),
			);
			// Browsers block a form redirect that leaves `form-action 'self'`.
			for (const { headers } of [page, res]) {
				expect(headers.get("Content-Security-Policy")).toContain(
					"form-action 'self';",
				);
				expect(headers.get("Location")).toBeNull();
			}
			expect(res.status).toBe(200);
			const html = await res.text();
			expect(pageTarget(html)).toBe(VERIFIED);
			expect(html).toContain(`href="${VERIFIED.replaceAll("&", "&amp;")}"`);
			expect(html).not.toContain(link.searchParams.get("token"));
			expect(verified(store)).toBe(true);

			expect(await browser.open(link)).toBe(VERIFIED);
			expect(browser.session()).toBeTruthy();
		});

		it("keeps the token out of the referrer and tells strangers to stop", async () => {
			const { app, link } = await signUpHere();
			const page = await app.request(routeOf(link));
			expect(page.headers.get("Referrer-Policy")).toBe("strict-origin");
			expect(await page.text()).toContain(
				"Only continue if you created this account.",
			);
		});

		it("returns to the app with an error when clicks are rate limited", async () => {
			const { app, link, store } = await signUpHere();
			const bad = new URL(link);
			bad.searchParams.set("token", "invalid");
			let res = await app.request("/email/verify", confirmation(bad));
			for (let i = 0; i < 100 && res.status === 200; i++) {
				res = await app.request("/email/verify", confirmation(bad));
			}
			res = await app.request("/email/verify", confirmation(link));
			expect(res.status).toBe(429);
			expect(res.headers.get("Retry-After")).toBeTruthy();
			expect(res.headers.get("Content-Type")).toContain("text/html");
			expect(pageTarget(await res.text())).toBe(
				`${RESUMED}&ploy_auth_error=rate_limited`,
			);
			expect(verified(store)).toBe(false);
		});

		it("does not count opening the page as an attempt", async () => {
			const { app, link } = await signUpHere();
			for (let i = 0; i < 50; i++) {
				expect((await app.request(routeOf(link))).status).toBe(200);
			}
			const res = await app.request("/email/verify", confirmation(link));
			expect(pageTarget(await res.text())).toBe(VERIFIED);
		});

		it("needs no button in a browser signed in to the account", async () => {
			const { app, inbox, store } = withInbox({
				verificationLinkSameBrowser: true,
			});
			const signup = await app.request("/signup", signupBody("a@example.com"));
			const session = cookieValue(signup, SESSION_COOKIE);
			const res = await app.request(routeOf(linkIn(inbox[0])), {
				headers: { Cookie: `${SESSION_COOKIE}=${session}` },
			});
			expect(res.headers.get("Location")).toBe(
				"https://app.example.com/welcome?ploy_auth_status=email_verified",
			);
			expect(verified(store)).toBe(true);
			expect(
				store.db.prepare("SELECT COUNT(*) AS n FROM ploy_sessions").get(),
			).toEqual({ n: 1 });
		});
	});
});

describe("password reset", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	async function requestReset(
		context: ReturnType<typeof withInbox>,
		email = "a@example.com",
	) {
		const res = await context.app.request(
			"/password/forgot",
			json({ email, redirect: "/account" }),
		);
		expect(res.status).toBe(200);
		return context.inbox.find((m) => m.subject.startsWith("Reset"));
	}

	it("resets the password, revokes sessions and sends a notice", async () => {
		const context = withInbox();
		const { app, inbox } = context;
		const signup = await app.request("/signup", signupBody("a@example.com"));
		const oldSession = cookieValue(signup, SESSION_COOKIE);

		const link = linkIn(await requestReset(context));
		expect(link.pathname).toBe("/_ploy/auth/reset-password");
		expect(link.searchParams.get("redirectTo")).toBe(
			"https://app.example.com/account",
		);
		const page = await app.request(routeOf(link));
		expect(await page.text()).toContain('id="form"');

		const token = link.searchParams.get("token");
		const reset = await app.request(
			"/password/reset",
			json({ token, password: "brand new password" }),
		);
		expect(reset.status).toBe(200);
		expect(inbox.at(-1)).toMatchObject({
			to: "a@example.com",
			subject: "Your Test App password was changed",
		});

		const me = await app.request("/me", {
			headers: { Authorization: `Bearer ${oldSession}` },
		});
		expect(me.status).toBe(401);
		const oldPassword = await app.request(
			"/signin",
			json({ email: "a@example.com", password: "password123" }),
		);
		expect(oldPassword.status).toBe(401);
		const newPassword = await app.request(
			"/signin",
			json({ email: "a@example.com", password: "brand new password" }),
		);
		expect(newPassword.status).toBe(200);
		expect(await newPassword.json()).toMatchObject({
			user: { emailVerified: true },
		});

		const reuse = await app.request(
			"/password/reset",
			json({ token, password: "another password" }),
		);
		expect(reuse.status).toBe(400);
		expect(await reuse.json()).toMatchObject({ code: "invalid_token" });
		const usedPage = await app.request(routeOf(link));
		const html = await usedPage.text();
		expect(html).toContain("This link is invalid or has expired.");
		expect(html).not.toContain('id="form"');
	});

	it("rejects expired reset tokens", async () => {
		const context = withInbox();
		await context.app.request("/signup", signupBody("a@example.com"));
		const token = linkIn(await requestReset(context)).searchParams.get("token");
		travel(61 * 60);
		const res = await context.app.request(
			"/password/reset",
			json({ token, password: "brand new password" }),
		);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "invalid_token" });
	});

	it("keeps the token valid when the new password is too weak", async () => {
		const context = withInbox();
		await context.app.request("/signup", signupBody("a@example.com"));
		const token = linkIn(await requestReset(context)).searchParams.get("token");
		const weak = await context.app.request(
			"/password/reset",
			json({ token, password: "short" }),
		);
		expect(weak.status).toBe(400);
		expect(await weak.json()).toMatchObject({ code: "weak_password" });
		const strong = await context.app.request(
			"/password/reset",
			json({ token, password: "long enough now" }),
		);
		expect(strong.status).toBe(200);
	});

	it("answers the same for unknown and password-less accounts", async () => {
		const context = withInbox();
		await context.app.request("/config");
		context.store.db
			.prepare(
				"INSERT INTO ploy_users (id, email, email_verified, password_hash, created_at, updated_at) VALUES ('u1', 'social@example.com', 1, '', 'now', 'now')",
			)
			.run();
		expect(await requestReset(context, "nobody@example.com")).toBeUndefined();
		expect(await requestReset(context, "social@example.com")).toBeUndefined();
		expect(context.inbox).toHaveLength(0);
	});

	it("is unavailable without a sender or with passwords disabled", async () => {
		const noSender = await setup().app.request(
			"/password/forgot",
			json({ email: "a@example.com" }),
		);
		expect(noSender.status).toBe(403);
		const disabled = await withInbox({ passwordEnabled: false }).app.request(
			"/password/forgot",
			json({ email: "a@example.com" }),
		);
		expect(disabled.status).toBe(403);
	});
});

/** Requests that send email without awaiting it finish on the next tick. */
const settle = () =>
	new Promise((resolve) => {
		setTimeout(resolve, 0);
	});

async function requestMagicLink(
	context: ReturnType<typeof withInbox>,
	body: Record<string, unknown>,
) {
	const res = await context.app.request(
		"/magic-link",
		json({ redirect: "/home", ...body }),
	);
	await settle();
	return res;
}

function lastMagicLink(context: ReturnType<typeof withInbox>) {
	const link = linkIn(context.inbox.at(-1));
	expect(link.pathname).toBe("/_ploy/auth/magic-link/verify");
	return { link, token: link.searchParams.get("token")! };
}

function verifyForm(token: string, origin = "https://app.example.com") {
	return {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Origin: origin,
		},
		body: new URLSearchParams({
			token,
			redirect: "https://app.example.com/home",
		}).toString(),
	};
}

describe("magic links", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("signs an existing user in; opening the link does not use it up", async () => {
		const context = withInbox({ magicLinkEnabled: true });
		const { app, inbox, store } = context;
		await app.request("/signup", signupBody("a@example.com"));
		inbox.length = 0;

		const res = await requestMagicLink(context, { email: "A@example.com" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ success: true });
		expect(inbox).toHaveLength(1);
		expect(inbox[0]).toMatchObject({
			to: "a@example.com",
			subject: "Your sign-in link for Test App",
		});
		expect(inbox[0].text).toContain("This link expires in 15 minutes");
		expect(inbox[0].text).toContain("If you did not request this");
		const { link, token } = lastMagicLink(context);
		expect(link.searchParams.get("redirect")).toBe(
			"https://app.example.com/home",
		);
		expect(
			store.db.prepare("SELECT token_hash FROM ploy_tokens").all(),
		).toEqual([{ token_hash: hashToken(token) }]);

		for (let i = 0; i < 2; i++) {
			const page = await app.request(routeOf(link));
			expect(page.status).toBe(200);
			expect(page.headers.get("Content-Security-Policy")).toContain(
				"form-action 'self'",
			);
			const html = await page.text();
			expect(html).toContain("Continue as a@example.com");
			expect(html).toContain('<form id="magic-form" method="post"');
			expect(cookieValue(page, SESSION_COOKIE)).toBeUndefined();
		}

		const verify = await app.request("/magic-link/verify", verifyForm(token));
		expect(verify.status).toBe(302);
		expect(verify.headers.get("Location")).toBe("https://app.example.com/home");
		const session = cookieValue(verify, SESSION_COOKIE);
		const me = await app.request("/me", {
			headers: { Authorization: `Bearer ${session}` },
		});
		expect(await me.json()).toMatchObject({
			user: { email: "a@example.com", emailVerified: true },
		});

		const reuse = await app.request("/magic-link/verify", verifyForm(token));
		expect(reuse.headers.get("Location")).toBe(
			"https://app.example.com/home?ploy_auth_error=invalid_token",
		);
		expect(cookieValue(reuse, SESSION_COOKIE)).toBeUndefined();
		const used = await (await app.request(routeOf(link))).text();
		expect(used).toContain("This link is invalid or has expired.");
		expect(used).not.toContain('<form id="magic-form"');
	});

	it("creates the account from the link, with the metadata given at request time", async () => {
		const context = withInbox({ magicLinkEnabled: true, requireName: true });
		const { app, inbox, store } = context;
		const nameless = await requestMagicLink(context, {
			email: "new@example.com",
		});
		expect(nameless.status).toBe(400);
		expect(await nameless.json()).toMatchObject({ code: "name_required" });
		expect(inbox).toHaveLength(0);

		const res = await requestMagicLink(context, {
			email: "new@example.com",
			metadata: { name: "New User" },
		});
		expect(res.status).toBe(200);
		expect(inbox[0]).toMatchObject({
			to: "new@example.com",
			subject: "Finish signing up for Test App",
		});
		expect(
			store.db.prepare("SELECT COUNT(*) AS n FROM ploy_users").get(),
		).toEqual({ n: 0 });

		const verify = await app.request(
			"/magic-link/verify",
			json({ token: lastMagicLink(context).token }),
		);
		expect(verify.status).toBe(200);
		expect(await verify.json()).toMatchObject({
			user: {
				email: "new@example.com",
				emailVerified: true,
				hasPassword: false,
				metadata: { name: "New User" },
			},
		});
		expect(cookieValue(verify, SESSION_COOKIE)).toBeTruthy();
		expect(
			store.db.prepare("SELECT password_hash FROM ploy_users").get(),
		).toEqual({ password_hash: "" });
	});

	it("answers the same for unknown addresses and sends nothing while sign-ups are off", async () => {
		const context = withInbox({
			magicLinkEnabled: true,
			allowSignups: false,
			requireName: true,
		});
		await context.app.request("/config");
		context.store.db
			.prepare(
				"INSERT INTO ploy_users (id, email, email_verified, password_hash, created_at, updated_at) VALUES ('u1', 'known@example.com', 1, '', 'now', 'now')",
			)
			.run();
		const unknown = await requestMagicLink(context, {
			email: "nobody@example.com",
		});
		const known = await requestMagicLink(context, {
			email: "known@example.com",
		});
		expect(unknown.status).toBe(200);
		expect(known.status).toBe(200);
		expect(await unknown.json()).toEqual(await known.json());
		expect(context.inbox.map((m) => m.to)).toEqual(["known@example.com"]);
		expect(
			context.store.db.prepare("SELECT email FROM ploy_tokens").all(),
		).toEqual([{ email: "known@example.com" }]);
	});

	it("rejects expired links and cleans up old tokens", async () => {
		const context = withInbox({ magicLinkEnabled: true });
		await requestMagicLink(context, { email: "a@example.com" });
		const { link, token } = lastMagicLink(context);

		travel(16 * 60);
		const page = await (await context.app.request(routeOf(link))).text();
		expect(page).toContain("This link is invalid or has expired.");
		const verify = await context.app.request(
			"/magic-link/verify",
			json({ token }),
		);
		expect(verify.status).toBe(400);
		expect(await verify.json()).toMatchObject({ code: "invalid_token" });

		travel(2 * 24 * 60 * 60);
		await requestMagicLink(context, { email: "b@example.com" });
		expect(
			context.store.db.prepare("SELECT email FROM ploy_tokens").all(),
		).toEqual([{ email: "b@example.com" }]);
	});

	it("satisfies required email verification and claims an unverified account", async () => {
		const context = withInbox({
			magicLinkEnabled: true,
			requireEmailVerification: true,
		});
		const { app } = context;
		await app.request("/signup", signupBody("a@example.com"));
		const blocked = await app.request(
			"/signin",
			json({ email: "a@example.com", password: "password123" }),
		);
		expect(blocked.status).toBe(403);

		await requestMagicLink(context, { email: "a@example.com" });
		const verify = await app.request(
			"/magic-link/verify",
			json({ token: lastMagicLink(context).token }),
		);
		expect(verify.status).toBe(200);
		expect(cookieValue(verify, SESSION_COOKIE)).toBeTruthy();
		// Whoever set the password never proved the address, so it is dropped.
		expect(await verify.json()).toMatchObject({
			user: { emailVerified: true, hasPassword: false },
		});
	});

	it("refuses form posts from other sites without using the token", async () => {
		const context = withInbox({ magicLinkEnabled: true });
		await requestMagicLink(context, { email: "a@example.com" });
		const { token } = lastMagicLink(context);
		const forged = await context.app.request(
			"/magic-link/verify",
			verifyForm(token, "https://evil.com"),
		);
		expect(forged.status).toBe(403);
		expect(await forged.json()).toMatchObject({ code: "invalid_origin" });
		const verify = await context.app.request(
			"/magic-link/verify",
			verifyForm(token),
		);
		expect(verify.headers.get("Location")).toBe("https://app.example.com/home");
	});

	it("is unavailable while disabled or without a sender", async () => {
		const disabled = await withInbox().app.request(
			"/magic-link",
			json({ email: "a@example.com" }),
		);
		expect(disabled.status).toBe(403);
		expect(await disabled.json()).toMatchObject({
			code: "magic_link_disabled",
		});
		const noSender = await setup({ magicLinkEnabled: true }).app.request(
			"/magic-link",
			json({ email: "a@example.com" }),
		);
		expect(noSender.status).toBe(403);
		expect(await noSender.json()).toMatchObject({ code: "email_unavailable" });
	});
});

async function requestCode(
	context: ReturnType<typeof withInbox>,
	body: Record<string, unknown>,
) {
	const res = await context.app.request("/email-code", json(body));
	await settle();
	return res;
}

function codeIn(message: AuthEmailMessage | undefined): string {
	const match = /Your code: (\d{6})/.exec(message?.text ?? "");
	if (!match) {
		throw new Error("no code in email");
	}
	return match[1];
}

const verifyCode = (
	context: ReturnType<typeof withInbox>,
	email: string,
	code: string,
) => context.app.request("/email-code/verify", json({ email, code }));

/** A 6-digit code that differs from `code`. */
const wrong = (code: string) =>
	String((Number(code) + 1) % 1_000_000).padStart(6, "0");

describe("email codes", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("signs an existing user in with the emailed code, once", async () => {
		const context = withInbox({ emailCodeEnabled: true });
		const { app, inbox, store } = context;
		await app.request("/signup", signupBody("a@example.com"));
		inbox.length = 0;

		const res = await requestCode(context, { email: "A@example.com" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ success: true });
		expect(inbox).toHaveLength(1);
		const code = codeIn(inbox[0]);
		expect(inbox[0]).toMatchObject({
			to: "a@example.com",
			subject: `${code} is your Test App sign-in code`,
		});
		expect(inbox[0].text).toContain("This code expires in 10 minutes");
		expect(inbox[0].text).not.toContain("https://");
		expect(inbox[0].html).toContain(`>${code}</p>`);

		const stored = store.db
			.prepare("SELECT purpose, token_hash FROM ploy_tokens")
			.all() as { purpose: string; token_hash: string }[];
		expect(stored).toHaveLength(1);
		expect(stored[0].purpose).toBe("email_code");
		expect(stored[0].token_hash).not.toContain(code);
		expect(stored[0].token_hash).not.toBe(hashToken(code));

		const bad = await verifyCode(context, "a@example.com", wrong(code));
		expect(bad.status).toBe(400);
		expect(await bad.json()).toMatchObject({ code: "invalid_code" });

		const ok = await verifyCode(context, "A@example.com", code);
		expect(ok.status).toBe(200);
		expect(await ok.json()).toMatchObject({
			user: { email: "a@example.com", emailVerified: true },
		});
		const session = cookieValue(ok, SESSION_COOKIE);
		const me = await app.request("/me", {
			headers: { Authorization: `Bearer ${session}` },
		});
		expect(me.status).toBe(200);

		const reuse = await verifyCode(context, "a@example.com", code);
		expect(reuse.status).toBe(400);
		expect(await reuse.json()).toMatchObject({ code: "invalid_code" });
		expect(cookieValue(reuse, SESSION_COOKIE)).toBeUndefined();
	});

	it("creates the account for a new address with the request's metadata", async () => {
		const context = withInbox({ emailCodeEnabled: true, requireName: true });
		const { inbox, store } = context;
		const nameless = await requestCode(context, { email: "new@example.com" });
		expect(nameless.status).toBe(400);
		expect(await nameless.json()).toMatchObject({ code: "name_required" });
		expect(inbox).toHaveLength(0);

		await requestCode(context, {
			email: "new@example.com",
			metadata: { name: "New User" },
		});
		const code = codeIn(inbox[0]);
		expect(inbox[0].subject).toBe(
			`${code} is your code to finish signing up for Test App`,
		);
		expect(
			store.db.prepare("SELECT COUNT(*) AS n FROM ploy_users").get(),
		).toEqual({ n: 0 });

		const verify = await verifyCode(context, "new@example.com", code);
		expect(verify.status).toBe(200);
		expect(await verify.json()).toMatchObject({
			user: {
				email: "new@example.com",
				emailVerified: true,
				hasPassword: false,
				metadata: { name: "New User" },
			},
		});
		expect(cookieValue(verify, SESSION_COOKIE)).toBeTruthy();
	});

	it("invalidates a code after five wrong guesses", async () => {
		const context = withInbox({ emailCodeEnabled: true });
		await requestCode(context, { email: "a@example.com" });
		const code = codeIn(context.inbox[0]);
		for (let i = 0; i < 5; i++) {
			const res = await verifyCode(context, "a@example.com", wrong(code));
			expect(await res.json()).toMatchObject({ code: "invalid_code" });
		}
		const locked = await verifyCode(context, "a@example.com", code);
		expect(locked.status).toBe(400);
		expect(await locked.json()).toMatchObject({ code: "too_many_attempts" });
		const after = await verifyCode(context, "a@example.com", code);
		expect(await after.json()).toMatchObject({ code: "invalid_code" });
		expect(
			context.store.db.prepare("SELECT COUNT(*) AS n FROM ploy_tokens").get(),
		).toEqual({ n: 0 });
	});

	it("rejects expired codes", async () => {
		const context = withInbox({ emailCodeEnabled: true });
		await requestCode(context, { email: "a@example.com" });
		const code = codeIn(context.inbox[0]);
		travel(11 * 60);
		const res = await verifyCode(context, "a@example.com", code);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "invalid_code" });
	});

	it("keeps only the newest code of an address", async () => {
		const context = withInbox({ emailCodeEnabled: true });
		await requestCode(context, { email: "a@example.com" });
		await requestCode(context, { email: "a@example.com" });
		const [first, second] = context.inbox.map(codeIn);
		expect(
			context.store.db.prepare("SELECT COUNT(*) AS n FROM ploy_tokens").get(),
		).toEqual({ n: 1 });
		if (first !== second) {
			const old = await verifyCode(context, "a@example.com", first);
			expect(await old.json()).toMatchObject({ code: "invalid_code" });
		}
		const latest = await verifyCode(context, "a@example.com", second);
		expect(latest.status).toBe(200);
	});

	it("answers the same for unknown addresses", async () => {
		const context = withInbox({ emailCodeEnabled: true, allowSignups: false });
		await context.app.request("/config");
		context.store.db
			.prepare(
				"INSERT INTO ploy_users (id, email, email_verified, password_hash, created_at, updated_at) VALUES ('u1', 'known@example.com', 1, '', 'now', 'now')",
			)
			.run();
		const unknown = await requestCode(context, { email: "nobody@example.com" });
		const known = await requestCode(context, { email: "known@example.com" });
		expect(unknown.status).toBe(200);
		expect(await unknown.json()).toEqual(await known.json());
		expect(context.inbox.map((m) => m.to)).toEqual(["known@example.com"]);

		const guessUnknown = await verifyCode(
			context,
			"nobody@example.com",
			"123456",
		);
		const guessKnown = await verifyCode(
			context,
			"known@example.com",
			wrong(codeIn(context.inbox[0])),
		);
		expect(guessUnknown.status).toBe(guessKnown.status);
		expect(await guessUnknown.json()).toEqual(await guessKnown.json());
	});

	it("claims an unverified password account", async () => {
		const context = withInbox({
			emailCodeEnabled: true,
			requireEmailVerification: true,
		});
		await context.app.request("/signup", signupBody("a@example.com"));
		context.inbox.length = 0;
		await requestCode(context, { email: "a@example.com" });
		const verify = await verifyCode(
			context,
			"a@example.com",
			codeIn(context.inbox[0]),
		);
		expect(verify.status).toBe(200);
		expect(await verify.json()).toMatchObject({
			user: { emailVerified: true, hasPassword: false },
		});
	});

	it("sends the link and the code in one email when both are enabled", async () => {
		const context = withInbox({
			emailCodeEnabled: true,
			magicLinkEnabled: true,
		});
		await requestMagicLink(context, { email: "a@example.com" });
		expect(context.inbox).toHaveLength(1);
		const code = codeIn(context.inbox[0]);
		expect(context.inbox[0].subject).toContain(code);
		expect(context.inbox[0].text).toContain(
			"This code and link expire in 10 minutes",
		);
		const { token } = lastMagicLink(context);
		const viaLink = await context.app.request(
			"/magic-link/verify",
			json({ token }),
		);
		expect(viaLink.status).toBe(200);

		await requestCode(context, { email: "a@example.com" });
		expect(context.inbox).toHaveLength(2);
		expect(lastMagicLink(context).token).toBeTruthy();
		const viaCode = await verifyCode(
			context,
			"a@example.com",
			codeIn(context.inbox[1]),
		);
		expect(viaCode.status).toBe(200);
	});

	it("is unavailable while disabled or without a sender", async () => {
		const disabled = await withInbox().app.request(
			"/email-code",
			json({ email: "a@example.com" }),
		);
		expect(disabled.status).toBe(403);
		expect(await disabled.json()).toMatchObject({
			code: "email_code_disabled",
		});
		const noSender = setup({ emailCodeEnabled: true });
		expect(await (await noSender.app.request("/config")).json()).toMatchObject({
			emailCode: false,
		});
		const res = await noSender.app.request(
			"/email-code/verify",
			json({ email: "a@example.com", code: "123456" }),
		);
		expect(await res.json()).toMatchObject({ code: "email_unavailable" });
		const withSender = withInbox({ emailCodeEnabled: true });
		expect(
			await (await withSender.app.request("/config")).json(),
		).toMatchObject({ emailCode: true });
	});
});

describe("email templates", () => {
	it("applies overrides as escaped text with placeholders", async () => {
		const { app, inbox } = withInbox({
			emailTemplates: {
				verify_email: {
					subject: "Welcome to {{app_name}}, {{email}}",
					heading: "<b>Hello</b>",
					body: 'Click <a href="x">here</a>.\n\nOr open {{link}} within {{expires_in}}. {{unknown}} {{code}}',
					buttonLabel: "Confirm {{app_name}}",
				},
			},
		});
		await app.request("/signup", signupBody("a@example.com"));
		const [message] = inbox;
		expect(message.subject).toBe("Welcome to Test App, a@example.com");
		expect(message.html).toContain("&lt;b&gt;Hello&lt;/b&gt;");
		expect(message.html).not.toContain("<b>Hello</b>");
		expect(message.html).not.toContain('<a href="x">');
		expect(message.html).toContain("Click &lt;a href=&quot;x&quot;&gt;here");
		expect(message.text).toContain("within 24 hours. {{unknown}} {{code}}");
		expect(message.text).toContain("Or open https://app.example.com/");
		expect(message.html).toContain(">Confirm Test App</a>");
		// The default footer and the link stay.
		expect(message.text).toContain("This link expires in 24 hours");
		expect(linkIn(message).pathname).toBe("/_ploy/auth/email/verify");
	});

	it("keeps the code prominent under a custom code template", async () => {
		const context = withInbox({
			emailCodeEnabled: true,
			emailTemplates: {
				email_code: { subject: "Code {{code}}", body: "Hi {{email}}" },
				magic_link: { subject: "unused" },
			},
		});
		await requestCode(context, { email: "a@example.com" });
		const [message] = context.inbox;
		const code = codeIn(message);
		expect(message.subject).toBe(`Code ${code}`);
		expect(message.text).toContain("Hi a@example.com");
		expect(message.html).toContain(`>${code}</p>`);
	});

	it("ignores empty fields", async () => {
		const { app, inbox } = withInbox({
			emailTemplates: { verify_email: { subject: "  ", body: "" } },
		});
		await app.request("/signup", signupBody("a@example.com"));
		expect(inbox[0].subject).toBe("Verify your email for Test App");
	});
});

describe("password change", () => {
	const change = (cookie: string | undefined, body: Record<string, unknown>) =>
		json(body, { Cookie: `${SESSION_COOKIE}=${cookie}` });

	it("changes the password, keeps this session and signs out the others", async () => {
		const { app, inbox } = withInbox();
		const signup = await app.request("/signup", signupBody("a@example.com"));
		const current = cookieValue(signup, SESSION_COOKIE);
		const other = cookieValue(
			await app.request(
				"/signin",
				json({ email: "a@example.com", password: "password123" }),
			),
			SESSION_COOKIE,
		);

		const wrong = await app.request(
			"/password/change",
			change(current, {
				currentPassword: "not-my-password",
				newPassword: "brand new password",
			}),
		);
		expect(wrong.status).toBe(401);
		expect(await wrong.json()).toMatchObject({ code: "invalid_credentials" });
		const missing = await app.request(
			"/password/change",
			change(current, { newPassword: "brand new password" }),
		);
		expect(missing.status).toBe(400);
		const weak = await app.request(
			"/password/change",
			change(current, { currentPassword: "password123", newPassword: "short" }),
		);
		expect(await weak.json()).toMatchObject({ code: "weak_password" });

		const res = await app.request(
			"/password/change",
			change(current, {
				currentPassword: "password123",
				newPassword: "brand new password",
			}),
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ user: { hasPassword: true } });
		expect(inbox.at(-1)).toMatchObject({
			to: "a@example.com",
			subject: "Your Test App password was changed",
		});
		expect(inbox.at(-1)?.text).toContain("Every other device was signed out.");

		const stillIn = await app.request("/me", {
			headers: { Authorization: `Bearer ${current}` },
		});
		expect(stillIn.status).toBe(200);
		const signedOut = await app.request("/me", {
			headers: { Authorization: `Bearer ${other}` },
		});
		expect(signedOut.status).toBe(401);
		const signin = await app.request(
			"/signin",
			json({ email: "a@example.com", password: "brand new password" }),
		);
		expect(signin.status).toBe(200);
	});

	it("sets a password for an account without one", async () => {
		const context = withInbox({ magicLinkEnabled: true });
		const { app, inbox } = context;
		await requestMagicLink(context, { email: "new@example.com" });
		const verify = await app.request(
			"/magic-link/verify",
			json({ token: lastMagicLink(context).token }),
		);
		const cookie = cookieValue(verify, SESSION_COOKIE);
		const me = await app.request("/me", {
			headers: { Authorization: `Bearer ${cookie}` },
		});
		expect(await me.json()).toMatchObject({ user: { hasPassword: false } });

		const res = await app.request(
			"/password/change",
			change(cookie, { newPassword: "my first password" }),
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ user: { hasPassword: true } });
		expect(inbox.at(-1)).toMatchObject({
			to: "new@example.com",
			subject: "A password was added to your Test App account",
		});
		const signin = await app.request(
			"/signin",
			json({ email: "new@example.com", password: "my first password" }),
		);
		expect(signin.status).toBe(200);
	});

	it("requires a session and enabled passwords", async () => {
		const anonymous = await setup().app.request(
			"/password/change",
			json({ newPassword: "brand new password" }),
		);
		expect(anonymous.status).toBe(401);
		const disabled = await setup({ passwordEnabled: false }).app.request(
			"/password/change",
			json({ newPassword: "brand new password" }),
		);
		expect(disabled.status).toBe(403);
	});
});

describe("hosted pages without their script", () => {
	const pages = ["sign-in", "sign-up", "forgot-password", "reset-password"];

	it("have no form that puts its fields into the address", async () => {
		const context = withInbox({ emailCodeEnabled: true });
		await context.app.request(
			"/signup",
			json({ email: "ann@example.com", password: "correct horse" }),
		);
		await context.app.request(
			"/password/forgot",
			json({ email: "ann@example.com" }),
		);
		const link = linkIn(
			context.inbox.find((message) => message.subject.startsWith("Reset")),
		);
		const addresses = [
			"/sign-in",
			"/sign-up",
			"/forgot-password",
			routeOf(link),
		];
		for (const address of addresses) {
			const html = await (await context.app.request(address)).text();
			const forms = html.match(/<form\b[^>]*>/g) ?? [];
			expect(forms.length, address).toBeGreaterThan(0);
			for (const form of forms) {
				expect(form, address).toContain('method="post"');
			}
		}
	});

	it.each(pages)("open again when the form is posted: %s", async (page) => {
		const { app, store } = setup();
		const query = "?redirectTo=%2Fa%3Fb%3D1&token=t";
		for (const origin of ["https://app.example.com", "null", undefined]) {
			const response = await app.request(`/${page}${query}`, {
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
					...(origin ? { Origin: origin } : {}),
				},
				body: "email=ann%40example.com&password=correct+horse&confirm=x",
			});
			expect(response.status).toBe(303);
			expect(response.headers.get("location")).toBe(`${page}${query}`);
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(await response.text()).toBe("");
		}
		expect(
			store.db.prepare("select count(*) as n from ploy_users").get(),
		).toEqual({ n: 0 });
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
		expect(resolveRedirect(runtime, "/\t/evil.com")).toBe(
			"https://app.example.com/",
		);
	});

	it("rejects protocol-relative paths without an app origin", () => {
		const { runtime } = setup({}, { appOrigin: null });
		expect(resolveRedirect(runtime, "/dashboard?a=1")).toBe("/dashboard?a=1");
		expect(resolveRedirect(runtime, "/")).toBe("/");
		for (const raw of [
			"//evil.com",
			"/\\evil.com",
			"/\t/evil.com",
			"/\n\\evil.com",
			"\t//evil.com",
			"/\r/evil.com",
		]) {
			expect(resolveRedirect(runtime, raw)).toBe("/");
		}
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

	describe("accounts with a linked provider and a passkey", () => {
		async function accountWithMethods(emailVerified: boolean) {
			const context = withInbox(
				{ providers, magicLinkEnabled: true },
				{
					fetch: googleFetch({
						sub: "g-linked",
						email: "linked@example.com",
						email_verified: true,
					}),
				},
			);
			const { app, store } = context;
			const signup = await app.request("/signup", signupBody("a@example.com"));
			const cookie = `; ${SESSION_COOKIE}=${cookieValue(signup, SESSION_COOKIE)}`;
			await googleSignIn(app, cookie);
			store.db
				.prepare(
					`INSERT INTO ploy_passkeys (id, user_id, public_key)
					 SELECT 'pk', id, 'key' FROM ploy_users WHERE email = 'a@example.com'`,
				)
				.run();
			store.db
				.prepare("UPDATE ploy_users SET email_verified = ?")
				.run(emailVerified ? 1 : 0);
			const methods = () =>
				store.db
					.prepare(
						`SELECT (SELECT COUNT(*) FROM ploy_identities i WHERE i.user_id = u.id) AS providers,
						        (SELECT COUNT(*) FROM ploy_passkeys p WHERE p.user_id = u.id) AS passkeys
						 FROM ploy_users u WHERE email = 'a@example.com'`,
					)
					.get();
			expect(methods()).toEqual({ providers: 1, passkeys: 1 });
			const googleAccount = async () => {
				const callback = await googleSignIn(app);
				const me = await app.request("/me", {
					headers: {
						Authorization: `Bearer ${cookieValue(callback, SESSION_COOKIE)}`,
					},
				});
				return ((await me.json()) as { user: { email: string } }).user.email;
			};
			return { ...context, methods, googleAccount, cookie };
		}

		async function signInWithLink(
			context: Awaited<ReturnType<typeof accountWithMethods>>,
		) {
			await requestMagicLink(context, { email: "a@example.com" });
			const { token } = lastMagicLink(context);
			const verified = await context.app.request(
				"/magic-link/verify",
				verifyForm(token),
			);
			expect(cookieValue(verified, SESSION_COOKIE)).toBeTruthy();
		}

		async function resetPassword({
			app,
			inbox,
		}: Awaited<ReturnType<typeof accountWithMethods>>) {
			await app.request("/password/forgot", json({ email: "a@example.com" }));
			const link = linkIn(inbox.find((m) => m.subject.startsWith("Reset")));
			const reset = await app.request(
				"/password/reset",
				json({
					token: link.searchParams.get("token"),
					password: "brand new password",
				}),
			);
			expect(reset.status).toBe(200);
		}

		it("starts over when a sign-in link verifies the address", async () => {
			const context = await accountWithMethods(false);
			await signInWithLink(context);

			expect(context.methods()).toEqual({ providers: 0, passkeys: 0 });
			expect(await context.googleAccount()).toBe("linked@example.com");
		});

		it("starts over when a password reset verifies the address", async () => {
			const context = await accountWithMethods(false);
			await resetPassword(context);

			expect(context.methods()).toEqual({ providers: 0, passkeys: 0 });
			expect(await context.googleAccount()).toBe("linked@example.com");
		});

		const proofs = [
			["a sign-in link", signInWithLink, null],
			["a password reset", resetPassword, "brand new password"],
		] as const;

		it.each(proofs)(
			"asks to sign in again after %s in between",
			async (_name, prove) => {
				const context = await accountWithMethods(false);
				const { app, runtime, store } = context;
				let proved = false;
				runtime.hooks = {
					before: async (name) => {
						if (name === "beforeSignIn" && !proved) {
							proved = true;
							await prove(context);
						}
						return { allow: true, message: null };
					},
					after: () => Promise.resolve(),
				};

				const signin = await app.request(
					"/signin",
					json({ email: "a@example.com", password: "password123" }),
				);
				expect(signin.status).toBe(401);
				expect(cookieValue(signin, SESSION_COOKIE)).toBeUndefined();

				store.db.prepare("UPDATE ploy_users SET email_verified = 0").run();
				const [user] = await store.query<StoredUser>(
					"SELECT * FROM ploy_users WHERE email = 'a@example.com'",
				);
				store.db.prepare("UPDATE ploy_users SET email_verified = 1").run();
				await expect(
					resolveOAuthUser(
						runtime,
						"google",
						{
							providerUserId: "g-later",
							email: null,
							emailVerified: false,
							name: null,
							image: null,
						},
						user,
					),
				).rejects.toMatchObject({ status: 401 });
				expect(context.methods()).toEqual({ providers: 0, passkeys: 0 });
			},
		);

		/** Prove the address right before or after a statement of a request. */
		function proveDuring(
			context: Awaited<ReturnType<typeof accountWithMethods>>,
			statement: string,
			prove: (typeof proofs)[number][1],
		) {
			const { store } = context;
			let proved = false;
			const proveOnce = async (sql: string) => {
				if (!proved && sql.includes(statement)) {
					proved = true;
					await prove(context);
				}
			};
			const { execute, query } = store;
			store.execute = async (sql, params) => {
				await proveOnce(sql);
				await execute(sql, params);
			};
			store.query = async <T>(sql: string, params?: unknown[]) => {
				const rows = await query<T>(sql, params);
				await proveOnce(sql);
				return rows;
			};
			return () => proved;
		}

		const signInWithPassword = async (
			{ app }: Awaited<ReturnType<typeof accountWithMethods>>,
			password: string,
		) =>
			(await app.request("/signin", json({ email: "a@example.com", password })))
				.status;

		it("sets no password when the address is verified in between", async () => {
			const context = await accountWithMethods(false);
			const { app, store, cookie } = context;
			store.db.prepare("UPDATE ploy_users SET password_hash = ''").run();

			const change = await app.request(
				new Request("http://localhost/password/change", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Cookie: cookie.slice(2),
					},
					body: new ReadableStream(
						{
							async pull(controller) {
								await signInWithLink(context);
								controller.enqueue(
									new TextEncoder().encode(
										'{"newPassword":"changed password"}',
									),
								);
								controller.close();
							},
						},
						{ highWaterMark: 0 },
					),
					duplex: "half",
				} as RequestInit),
			);

			expect(change.status).toBe(409);
			expect(await signInWithPassword(context, "changed password")).toBe(401);
		});

		it.each(proofs)(
			"keeps the password from %s while an older hash is renewed",
			async (_name, prove, current) => {
				const context = await accountWithMethods(false);
				const legacy = `salt:${pbkdf2Sync("password123", "salt", 100000, 64, "sha512").toString("hex")}`;
				context.store.db
					.prepare("UPDATE ploy_users SET password_hash = ?")
					.run(legacy);
				const proved = proveDuring(
					context,
					"SET password_hash = ?, updated_at",
					prove,
				);

				expect(await signInWithPassword(context, "password123")).toBe(401);

				expect(proved()).toBe(true);
				expect(await signInWithPassword(context, "password123")).toBe(401);
				if (current) {
					expect(await signInWithPassword(context, current)).toBe(200);
				}
			},
		);

		it("asks to sign in again when the provider was removed in between", async () => {
			const context = await accountWithMethods(false);
			const proved = proveDuring(
				context,
				"SELECT id, user_id FROM ploy_identities",
				signInWithLink,
			);

			const callback = await googleSignIn(context.app);

			expect(proved()).toBe(true);
			expect(cookieValue(callback, SESSION_COOKIE)).toBeUndefined();
			expect(callback.headers.get("Location")).toContain(
				"ploy_auth_error=unauthorized",
			);
		});

		it("accepts no session that ended while it was read", async () => {
			const context = await accountWithMethods(false);
			const proved = proveDuring(
				context,
				"SELECT id, user_id, revoked",
				signInWithLink,
			);

			const me = await context.app.request("/me", {
				headers: { Cookie: context.cookie.slice(2) },
			});

			expect(proved()).toBe(true);
			expect(me.status).toBe(401);
		});

		it("accepts no passkey that was removed while it was read", async () => {
			const context = await accountWithMethods(false);
			const { app } = context;
			vi.mocked(webauthn.verifyAuthenticationResponse).mockResolvedValueOnce({
				verified: true,
				authenticationInfo: {
					credentialID: "pk",
					newCounter: 1,
					userVerified: true,
					credentialDeviceType: "singleDevice",
					credentialBackedUp: false,
					origin: "https://app.example.com",
					rpID: "app.example.com",
				},
			});
			const options = await app.request(
				"/passkey/login/options",
				json({}, { Origin: "https://app.example.com" }),
			);
			const proved = proveDuring(
				context,
				"SELECT * FROM ploy_passkeys WHERE id",
				signInWithLink,
			);

			const login = await app.request(
				"/passkey/login/verify",
				json(
					{ response: { id: "pk" } },
					{ Cookie: `${FLOW_COOKIE}=${cookieValue(options, FLOW_COOKIE)}` },
				),
			);
			vi.mocked(webauthn.verifyAuthenticationResponse).mockReset();

			expect(proved()).toBe(true);
			expect(login.status).toBe(401);
			expect(cookieValue(login, SESSION_COOKIE)).toBeUndefined();
		});

		it("starts over again when an attempt did not finish", async () => {
			const context = await accountWithMethods(false);
			const { store } = context;
			const execute = store.execute;
			store.execute = async (sql, params) => {
				if (sql.startsWith("DELETE FROM ploy_identities")) {
					throw new Error("store unavailable");
				}
				await execute(sql, params);
			};
			await expect(signInWithLink(context)).rejects.toThrow();
			store.execute = execute;

			await signInWithLink(context);
			expect(context.methods()).toEqual({ providers: 0, passkeys: 0 });
		});

		it("keeps both when the address was verified before a reset", async () => {
			const context = await accountWithMethods(true);
			await resetPassword(context);

			expect(context.methods()).toEqual({ providers: 1, passkeys: 1 });
			expect(await context.googleAccount()).toBe("a@example.com");
		});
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
		expect(res.status).toBe(403);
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

describe("imported credentials", () => {
	it("signs in a Better Auth user with the same ID and upgrades the hash once", async () => {
		const { app, store } = setup({ allowSignups: false });
		await app.request("/config");
		const password = "migrated-ｐａｓｓword";
		const salt = "00112233445566778899aabbccddeeff";
		const key = scryptSync(password.normalize("NFKC"), salt, 64, {
			N: 16384,
			r: 16,
			p: 1,
			maxmem: 64 * 1024 * 1024,
		});
		const hash = normalizeImportedPasswordHash(
			`${salt}:${key.toString("hex")}`,
			"better-auth",
		);
		store.db
			.prepare(
				"INSERT INTO ploy_users (id, email, email_verified, password_hash) VALUES (?, ?, 1, ?)",
			)
			.run("existing-app-user-id", "migrated@example.com", hash);
		const signin = await app.request(
			"/signin",
			json({ email: "migrated@example.com", password }),
		);
		expect(signin.status).toBe(200);
		expect(await signin.json()).toMatchObject({
			user: { id: "existing-app-user-id", emailVerified: true },
		});
		const upgraded = store.db
			.prepare("SELECT password_hash FROM ploy_users WHERE id = ?")
			.get("existing-app-user-id") as { password_hash: string };
		expect(upgraded.password_hash).toMatch(/^scrypt\$16384\$8\$5\$/);
		const again = await app.request(
			"/signin",
			json({ email: "migrated@example.com", password }),
		);
		expect(again.status).toBe(200);
		expect(
			store.db
				.prepare("SELECT password_hash FROM ploy_users WHERE id = ?")
				.get("existing-app-user-id"),
		).toEqual(upgraded);
	});
});

describe("imported social accounts", () => {
	it("keeps the imported ID when the provider email changes and sign-ups are closed", async () => {
		const { app, store } = setup(
			{
				allowSignups: false,
				providers: {
					google: { clientId: "google-client", clientSecret: "google-secret" },
				},
			},
			{
				fetch: googleFetch({
					sub: "source-subject",
					email: "changed@example.com",
					email_verified: true,
				}),
			},
		);
		await app.request("/config");
		store.db
			.prepare(
				"INSERT INTO ploy_users (id, email, email_verified, password_hash) VALUES (?, ?, 1, '')",
			)
			.run("source-user-id", "original@example.com");
		store.db
			.prepare(
				"INSERT INTO ploy_identities (id, user_id, provider, provider_user_id, email, email_verified) VALUES (?, ?, 'google', ?, ?, 1)",
			)
			.run(
				"imported-identity",
				"source-user-id",
				"source-subject",
				"original@example.com",
			);
		const callback = await googleSignIn(app);
		expect(callback.status).toBe(302);
		expect(callback.headers.get("Location")).toBe(
			"https://app.example.com/welcome",
		);
		const token = cookieValue(callback, SESSION_COOKIE);
		expect(token).toBeTruthy();
		const me = await app.request("/me", {
			headers: { Cookie: `${SESSION_COOKIE}=${token}` },
		});
		expect(await me.json()).toMatchObject({
			user: { id: "source-user-id", email: "original@example.com" },
		});
		expect(
			store.db.prepare("SELECT count(*) AS n FROM ploy_users").get(),
		).toEqual({ n: 1 });
	});
});

describe("auth hooks", () => {
	type HookFn = (event: Record<string, unknown>) => unknown;

	/** Runs `hooks` through the same runtime the worker wrappers embed. */
	function withHooks(
		hooks: Record<string, HookFn>,
		settings: Partial<AuthSettings> = {},
		overrides: Partial<AuthRuntime> = {},
	) {
		const calls: { name: string; event: Record<string, unknown> }[] = [];
		const failures: string[] = [];
		const runtime = createAuthHooks({
			call: (name, event) => {
				calls.push({ name, event: event as Record<string, unknown> });
				return runAuthHook(
					{ auth: hooks },
					new Request("http://worker/_ploy/auth/hook", {
						method: "POST",
						headers: { "X-Ploy-Auth-Hook": name },
						body: JSON.stringify({ event }),
					}),
					{},
					{},
				);
			},
			onError: (error) => failures.push(error.message),
			retryDelaysMs: [0],
		});
		const context = withInbox(settings, { hooks: runtime, ...overrides });
		const named = (name: string) =>
			calls.filter((call) => call.name === name).map((call) => call.event);
		return { ...context, calls, failures, named };
	}

	beforeEach(() => {
		vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("lets beforeSignUp replace the metadata and announces the sign-up", async () => {
		const { app, store, named } = withHooks({
			beforeSignUp: (event) => ({
				metadata: { ...(event.metadata as object), plan: "free" },
			}),
		});
		const res = await app.request(
			"/signup",
			json({
				email: "new@example.com",
				password: "password123",
				metadata: { name: "Ada" },
			}),
		);
		expect(res.status).toBe(200);
		const row = store.db.prepare("SELECT metadata FROM ploy_users").get() as {
			metadata: string;
		};
		expect(JSON.parse(row.metadata)).toEqual({ name: "Ada", plan: "free" });
		expect(named("beforeSignUp")).toEqual([
			expect.objectContaining({
				email: "new@example.com",
				method: "password",
				provider: null,
				ip: "203.0.113.4",
				metadata: { name: "Ada" },
			}),
		]);
		await vi.waitFor(() => {
			expect(named("afterSignUp")).toHaveLength(1);
			expect(named("afterSignIn")).toEqual([
				expect.objectContaining({ newUser: true, method: "password" }),
			]);
		});
		expect(named("beforeSignIn")).toHaveLength(0);
	});

	it("refuses a sign-up with the hook's message and creates nothing", async () => {
		const { app, store } = withHooks({
			beforeSignUp: (event) =>
				String(event.email).endsWith("@blocked.test")
					? { allow: false, message: "Use your work email." }
					: undefined,
		});
		const res = await app.request(
			"/signup",
			json({ email: "a@blocked.test", password: "password123" }),
		);
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({
			code: "signup_blocked",
			message: "Use your work email.",
		});
		expect(
			store.db.prepare("SELECT COUNT(*) AS n FROM ploy_users").get(),
		).toEqual({ n: 0 });
	});

	it("fails closed when a before hook throws", async () => {
		const { app, failures } = withHooks({
			beforeSignUp: () => {
				throw new Error("CRM down");
			},
		});
		const res = await app.request(
			"/signup",
			json({ email: "a@example.com", password: "password123" }),
		);
		expect(res.status).toBe(503);
		expect(await res.json()).toMatchObject({ code: "hook_failed" });
		expect(failures).toEqual(["CRM down"]);
	});

	it("refuses invalid metadata from beforeSignUp", async () => {
		const { app } = withHooks({ beforeSignUp: () => ({ metadata: [1] }) });
		const res = await app.request(
			"/signup",
			json({ email: "a@example.com", password: "password123" }),
		);
		expect(res.status).toBe(503);
	});

	it("runs beforeSignIn for existing users only after the password checks out", async () => {
		const { app, named } = withHooks({
			beforeSignIn: (event) =>
				(event.user as { email: string }).email === "banned@example.com"
					? { allow: false }
					: null,
		});
		await app.request("/signup", signupBody("banned@example.com"));
		const wrong = await app.request(
			"/signin",
			json({ email: "banned@example.com", password: "wrong-password" }),
		);
		expect(wrong.status).toBe(401);
		expect(named("beforeSignIn")).toHaveLength(0);

		const res = await app.request(
			"/signin",
			json({ email: "banned@example.com", password: "password123" }),
		);
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({
			code: "signin_blocked",
			message: "Sign-in is not allowed for this account.",
		});
		expect(cookieValue(res, SESSION_COOKIE)).toBeUndefined();
	});

	it("runs beforeSignUp for social sign-ups and redirects with its code", async () => {
		const fetchMock = googleFetch({
			sub: "g-hook",
			email: "new@example.com",
			email_verified: true,
		});
		const { app, store, named } = withHooks(
			{ beforeSignUp: () => false },
			{
				providers: { google: { clientId: "google-client", clientSecret: "s" } },
			},
			{ fetch: fetchMock },
		);
		const callback = await googleSignIn(app);
		expect(callback.headers.get("Location")).toBe(
			"https://app.example.com/welcome?ploy_auth_error=signup_blocked",
		);
		expect(named("beforeSignUp")).toEqual([
			expect.objectContaining({ method: "oauth", provider: "google" }),
		]);
		expect(
			store.db.prepare("SELECT COUNT(*) AS n FROM ploy_users").get(),
		).toEqual({ n: 0 });
	});

	it("announces social sign-ups as verified and linked", async () => {
		const fetchMock = googleFetch({
			sub: "g-hook-2",
			email: "new@example.com",
			email_verified: true,
		});
		const { app, named } = withHooks(
			{},
			{
				providers: { google: { clientId: "google-client", clientSecret: "s" } },
			},
			{ fetch: fetchMock },
		);
		await googleSignIn(app);
		await vi.waitFor(() => {
			expect(named("afterSignUp")).toEqual([
				expect.objectContaining({ method: "oauth", provider: "google" }),
			]);
			expect(named("afterEmailVerified")).toHaveLength(1);
			expect(named("afterIdentityLinked")).toEqual([
				expect.objectContaining({
					provider: "google",
					email: "new@example.com",
				}),
			]);
		});
	});

	it("runs beforeSignUp when a sign-in link creates the account", async () => {
		const context = withHooks(
			{ beforeSignUp: () => ({ allow: false, message: "Invite only." }) },
			{ magicLinkEnabled: true },
		);
		await requestMagicLink(context, { email: "new@example.com" });
		const { token } = lastMagicLink(context);
		const verify = await context.app.request(
			"/magic-link/verify",
			verifyForm(token),
		);
		expect(verify.headers.get("Location")).toBe(
			"https://app.example.com/home?ploy_auth_error=signup_blocked",
		);
		expect(context.named("beforeSignUp")).toEqual([
			expect.objectContaining({ method: "magic_link" }),
		]);
	});

	it("announces email verification, password reset and sign-out", async () => {
		const context = withHooks({}, { requireEmailVerification: true });
		const { app, inbox, named } = context;
		await app.request("/signup", signupBody("a@example.com"));
		await app.request(routeOf(linkIn(inbox.at(-1))));
		await vi.waitFor(() => {
			expect(named("afterEmailVerified")).toHaveLength(1);
		});

		await app.request("/password/forgot", json({ email: "a@example.com" }));
		await settle();
		const reset = linkIn(inbox.at(-1));
		await app.request(
			"/password/reset",
			json({
				token: reset.searchParams.get("token"),
				password: "new-password-1",
			}),
		);
		const signin = await app.request(
			"/signin",
			json({ email: "a@example.com", password: "new-password-1" }),
		);
		await app.request(
			"/signout",
			json(
				{},
				{ Cookie: `${SESSION_COOKIE}=${cookieValue(signin, SESSION_COOKIE)}` },
			),
		);
		await vi.waitFor(() => {
			expect(named("afterPasswordReset")).toHaveLength(1);
			expect(named("afterSignOut")).toEqual([
				expect.objectContaining({ userId: expect.any(String) as string }),
			]);
		});
		expect(named("afterEmailVerified")).toHaveLength(1);
	});

	it("retries a failed after hook and never fails the request", async () => {
		let attempts = 0;
		const { app, failures } = withHooks({
			afterSignUp: () => {
				attempts++;
				throw new Error("webhook down");
			},
		});
		const res = await app.request("/signup", signupBody("a@example.com"));
		expect(res.status).toBe(200);
		await vi.waitFor(() => {
			expect(failures).toEqual(["webhook down"]);
		});
		expect(attempts).toBe(2);
	});
});

describe("auth hook event boundaries", () => {
	it("emits one sign-out event only when an active session is revoked", async () => {
		const after = vi.fn(() => Promise.resolve());
		const { app } = setup(
			{},
			{
				hooks: {
					before: () => Promise.resolve({ allow: true, message: null }),
					after,
				},
			},
		);
		const signup = await app.request(
			"/signup",
			json({ email: "signout@example.com", password: "password123" }),
		);
		const token = cookieValue(signup, SESSION_COOKIE);
		after.mockClear();
		await Promise.all(
			[1, 2].map(() =>
				app.request(
					"/signout",
					json({}, { Cookie: `${SESSION_COOKIE}=${token}` }),
				),
			),
		);
		await app.request(
			"/signout",
			json({}, { Cookie: `${SESSION_COOKIE}=${token}` }),
		);
		expect(after).toHaveBeenCalledTimes(1);
		expect(after).toHaveBeenCalledWith(
			"afterSignOut",
			expect.objectContaining({ userId: expect.any(String) }),
		);
	});
	it("rejects signup metadata whose UTF-8 representation exceeds the limit", async () => {
		const { app } = setup();
		const response = await app.request(
			"/signup",
			json({
				email: "unicode@example.com",
				password: "password123",
				metadata: { name: "😀".repeat(300) },
			}),
		);
		expect(response.status).toBe(400);
	});
});

describe("before hooks across sign-in methods", () => {
	it.each(["magic_link", "email_code"] as const)(
		"refuses an existing %s user without leaking credentials",
		async (method) => {
			const before = vi.fn(() =>
				Promise.resolve({ allow: true, message: null }),
			);
			const context = withInbox(
				{ magicLinkEnabled: true, emailCodeEnabled: true },
				{ hooks: { before, after: () => Promise.resolve() } },
			);
			await context.app.request("/signup", signupBody("banned@example.com"));
			before.mockResolvedValue({ allow: false, message: null });
			let response: Response;
			if (method === "email_code") {
				await requestCode(context, { email: "banned@example.com" });
				response = await verifyCode(
					context,
					"banned@example.com",
					codeIn(context.inbox.at(-1)),
				);
			} else {
				await requestMagicLink(context, { email: "banned@example.com" });
				response = await context.app.request(
					"/magic-link/verify",
					json({ token: lastMagicLink(context).token }),
				);
			}
			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({ code: "signin_blocked" });
			expect(cookieValue(response, SESSION_COOKIE)).toBeUndefined();
			expect(before).toHaveBeenLastCalledWith(
				"beforeSignIn",
				expect.objectContaining({
					method,
					user: expect.objectContaining({ email: "banned@example.com" }),
				}),
			);
			const serialized = JSON.stringify(before.mock.calls);
			expect(serialized).not.toContain("password123");
			expect(serialized).not.toContain("password_hash");
			expect(serialized).not.toContain("token_hash");
		},
	);
	it("refuses passkey sign-up before issuing a challenge", async () => {
		const before = vi.fn(() =>
			Promise.resolve({ allow: false, message: null }),
		);
		const { app } = setup(
			{},
			{ hooks: { before, after: () => Promise.resolve() } },
		);
		const response = await app.request(
			"/passkey/register/options",
			json({ email: "new@example.com" }, { Origin: "https://app.example.com" }),
		);
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({ code: "signup_blocked" });
		expect(before).toHaveBeenCalledWith(
			"beforeSignUp",
			expect.objectContaining({ method: "passkey" }),
		);
		expect(cookieValue(response, FLOW_COOKIE)).toBeUndefined();
	});
	it("runs beforeSignIn only after a passkey verifies", async () => {
		const before = vi.fn(() => Promise.resolve({ allow: true, message: null }));
		const { app, store } = setup(
			{},
			{ hooks: { before, after: () => Promise.resolve() } },
		);
		await app.request("/signup", signupBody("key@example.com"));
		const user = store.db.prepare("SELECT id FROM ploy_users").get() as {
			id: string;
		};
		store.db
			.prepare(
				"INSERT INTO ploy_passkeys (id, user_id, public_key) VALUES (?, ?, ?)",
			)
			.run("key", user.id, "AQ");
		before.mockClear();
		before.mockResolvedValue({ allow: false, message: null });
		const verify = vi.mocked(webauthn.verifyAuthenticationResponse);
		try {
			verify.mockResolvedValueOnce({
				verified: false,
				authenticationInfo: {
					credentialID: "key",
					newCounter: 1,
					userVerified: false,
					credentialDeviceType: "singleDevice",
					credentialBackedUp: false,
					origin: "https://app.example.com",
					rpID: "app.example.com",
				},
			});
			const attempt = async () => {
				const options = await app.request(
					"/passkey/login/options",
					json({}, { Origin: "https://app.example.com" }),
				);
				return await app.request(
					"/passkey/login/verify",
					json(
						{ response: { id: "key" } },
						{ Cookie: `${FLOW_COOKIE}=${cookieValue(options, FLOW_COOKIE)}` },
					),
				);
			};
			expect((await attempt()).status).toBe(401);
			expect(before).not.toHaveBeenCalled();
			verify.mockResolvedValueOnce({
				verified: true,
				authenticationInfo: {
					credentialID: "key",
					newCounter: 1,
					userVerified: true,
					credentialDeviceType: "singleDevice",
					credentialBackedUp: false,
					origin: "https://app.example.com",
					rpID: "app.example.com",
				},
			});
			const refused = await attempt();
			expect(refused.status).toBe(403);
			expect(before).toHaveBeenCalledWith(
				"beforeSignIn",
				expect.objectContaining({ method: "passkey" }),
			);
			expect(cookieValue(refused, SESSION_COOKIE)).toBeUndefined();
		} finally {
			verify.mockReset();
		}
	});
	it("keeps HTML refusal text out of social redirect URLs", async () => {
		const before = vi.fn(() =>
			Promise.resolve({
				allow: false,
				message: "<img src=x onerror=alert(1)>",
			}),
		);
		const { app } = setup(
			{
				providers: {
					google: {
						clientId: "google-client",
						clientSecret: "local-placeholder",
					},
				},
			},
			{
				fetch: googleFetch({
					sub: "safe-refusal",
					email: "new@example.com",
					email_verified: true,
				}),
				hooks: { before, after: () => Promise.resolve() },
			},
		);
		const response = await googleSignIn(app);
		expect(response.headers.get("Location")).toBe(
			"https://app.example.com/welcome?ploy_auth_error=signup_blocked",
		);
	});
});

vi.mock("@simplewebauthn/server", async (importOriginal) => {
	const actual = await importOriginal<typeof webauthn>();
	return {
		...actual,
		verifyAuthenticationResponse: vi.fn(actual.verifyAuthenticationResponse),
	};
});

describe("GitHub lifecycle hooks", () => {
	it("checks existing social sign-ins without exposing provider credentials", async () => {
		const before = vi.fn(() => Promise.resolve({ allow: true, message: null }));
		const after = vi.fn(() => Promise.resolve());
		const fetchMock = vi.fn<typeof fetch>((input) => {
			const url = String(input);
			if (url === "https://github.com/login/oauth/access_token") {
				return Promise.resolve(
					Response.json({ access_token: "local-oauth-token" }),
				);
			}
			if (url === "https://api.github.com/user") {
				return Promise.resolve(
					Response.json({
						id: 1,
						login: "test",
						name: "Test",
						avatar_url: null,
					}),
				);
			}
			if (url === "https://api.github.com/user/emails") {
				return Promise.resolve(
					Response.json([
						{ email: "github@example.com", verified: true, primary: true },
					]),
				);
			}
			return Promise.resolve(new Response(null, { status: 404 }));
		});
		const { app } = setup(
			{
				providers: {
					github: {
						clientId: "local-client",
						clientSecret: "local-placeholder",
					},
				},
			},
			{ fetch: fetchMock, hooks: { before, after } },
		);
		const login = async () => {
			const begin = await app.request("/oauth/github?redirectTo=/welcome");
			const state = new URL(begin.headers.get("Location")!).searchParams.get(
				"state",
			);
			return await app.request(
				`/callback/github?state=${state}&code=local-code`,
				{
					headers: {
						Cookie: `${FLOW_COOKIE}=${cookieValue(begin, FLOW_COOKIE)}`,
					},
				},
			);
		};
		expect(cookieValue(await login(), SESSION_COOKIE)).toBeTruthy();
		expect(before).toHaveBeenCalledWith(
			"beforeSignUp",
			expect.objectContaining({ method: "oauth", provider: "github" }),
		);
		before.mockResolvedValue({ allow: false, message: null });
		after.mockClear();
		const refused = await login();
		expect(
			new URL(refused.headers.get("Location")!).searchParams.get(
				"ploy_auth_error",
			),
		).toBe("signin_blocked");
		expect(before).toHaveBeenLastCalledWith(
			"beforeSignIn",
			expect.objectContaining({ method: "oauth", provider: "github" }),
		);
		expect(cookieValue(refused, SESSION_COOKIE)).toBeUndefined();
		expect(after).not.toHaveBeenCalledWith("afterSignIn", expect.anything());
		expect(JSON.stringify(before.mock.calls)).not.toContain(
			"local-oauth-token",
		);
	});
});

describe("production auth store contract", () => {
	it("announces sign-out when mutation queries return no rows", async () => {
		const after = vi.fn(() => Promise.resolve());
		const { app, store } = setup(
			{},
			{
				hooks: {
					before: () => Promise.resolve({ allow: true, message: null }),
					after,
				},
			},
		);
		const query = store.query;
		store.query = async <T>(
			sql: string,
			params: unknown[] = [],
		): Promise<T[]> => {
			if (!/^(SELECT|PRAGMA|EXPLAIN)\b/i.test(sql.trim())) {
				await store.execute(sql, params);
				return [];
			}
			return await query<T>(sql, params);
		};
		const signup = await app.request(
			"/signup",
			signupBody("remote-store@example.com"),
		);
		const token = cookieValue(signup, SESSION_COOKIE);
		after.mockClear();
		await Promise.all(
			[1, 2, 3].map(() =>
				app.request(
					"/signout",
					json({}, { Cookie: `${SESSION_COOKIE}=${token}` }),
				),
			),
		);
		expect(after).toHaveBeenCalledTimes(1);
		expect(after).toHaveBeenCalledWith(
			"afterSignOut",
			expect.objectContaining({ userId: expect.any(String) }),
		);
	});
});

describe("provider tokens", () => {
	const CALENDAR = "https://www.googleapis.com/auth/calendar.readonly";
	const providers = {
		google: {
			clientId: "google-client",
			clientSecret: "google-secret",
			scopes: [CALENDAR],
		},
	};

	function tokenFetch(
		grant: Record<string, unknown>,
		refresh: () => Response = () =>
			Response.json({ access_token: "refreshed", expires_in: 3600 }),
	) {
		return vi.fn<typeof fetch>((_input, init) => {
			const body = new URLSearchParams(String(init?.body));
			if (body.get("grant_type") === "refresh_token") {
				return Promise.resolve(refresh());
			}
			return Promise.resolve(
				Response.json({
					id_token: idToken({
						iss: "https://accounts.google.com",
						aud: "google-client",
						sub: "g-tokens",
						email: "tokens@example.com",
						email_verified: true,
					}),
					...grant,
				}),
			);
		});
	}

	async function signIn(fetchMock: typeof fetch) {
		const { app, store } = setup({ providers }, { fetch: fetchMock });
		const callback = await googleSignIn(app);
		const session = cookieValue(callback, SESSION_COOKIE)!;
		const read = (headers: Record<string, string> = {}) =>
			app.request("/provider-token/google", {
				headers: { Authorization: `Bearer ${session}`, ...headers },
			});
		return { app, store, read };
	}

	it("stores the tokens encrypted and hands them to server code only", async () => {
		const { store, read } = await signIn(
			tokenFetch({
				access_token: "ya29.secret-access",
				refresh_token: "1//secret-refresh",
				expires_in: 3600,
				scope: `openid email ${CALENDAR}`,
			}),
		);
		const row = store.db
			.prepare(
				"SELECT access_token, refresh_token, scopes FROM ploy_identities",
			)
			.get() as Record<string, string>;
		expect(row.access_token).toMatch(/^v1\./);
		expect(JSON.stringify(row)).not.toContain("secret-access");
		expect(JSON.stringify(row)).not.toContain("secret-refresh");
		expect(row.scopes).toBe(`openid email ${CALENDAR}`);

		const response = await read();
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		const body = (await response.json()) as Record<string, unknown>;
		expect(body).toMatchObject({
			provider: "google",
			accessToken: "ya29.secret-access",
			scopes: ["openid", "email", CALENDAR],
			missingScopes: [],
		});
		expect(body).not.toHaveProperty("refreshToken");

		const browserHeaders: Record<string, string>[] = [
			{ "X-Ploy-Auth-Transport": "browser" },
			{ "Sec-Fetch-Site": "same-origin" },
			{ Origin: "https://app.example.com" },
			{ "X-Forwarded-Host": "localhost:3000" },
		];
		for (const headers of browserHeaders) {
			const browser = await read(headers);
			expect(browser.status).toBe(403);
			expect(await browser.json()).toMatchObject({ code: "server_only" });
		}
	});

	it("refreshes an expired access token and keeps the refresh token", async () => {
		const fetchMock = tokenFetch({
			access_token: "expired",
			refresh_token: "1//refresh",
			expires_in: 30,
			scope: `openid ${CALENDAR}`,
		});
		const { read } = await signIn(fetchMock);
		const response = await read();
		expect(await response.json()).toMatchObject({
			accessToken: "refreshed",
			scopes: ["openid", CALENDAR],
		});
		const refreshBody = new URLSearchParams(
			String(fetchMock.mock.calls.at(-1)?.[1]?.body),
		);
		expect(refreshBody.get("refresh_token")).toBe("1//refresh");

		const again = await read();
		expect(await again.json()).toMatchObject({ accessToken: "refreshed" });
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("asks for a new sign-in when the refresh fails", async () => {
		const { read } = await signIn(
			tokenFetch(
				{ access_token: "expired", refresh_token: "revoked", expires_in: 1 },
				() => Response.json({ error: "invalid_grant" }, { status: 400 }),
			),
		);
		const response = await read();
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			code: "provider_reauth_required",
		});
	});

	it("reports configured scopes the user has not granted", async () => {
		const { read } = await signIn(
			tokenFetch({ access_token: "at", scope: "openid email" }),
		);
		expect(await (await read()).json()).toMatchObject({
			missingScopes: [CALENDAR],
		});
	});

	it("updates the stored token when the user signs in again", async () => {
		let grant = 0;
		const { app, store, read } = await signIn(
			vi.fn<typeof fetch>(() =>
				Promise.resolve(
					Response.json({
						id_token: idToken({
							iss: "https://accounts.google.com",
							aud: "google-client",
							sub: "g-relink",
							email: "relink@example.com",
							email_verified: true,
						}),
						access_token: `token-${++grant}`,
						scope: grant === 1 ? "openid" : `openid ${CALENDAR}`,
					}),
				),
			),
		);
		await googleSignIn(app);
		expect(await (await read()).json()).toMatchObject({
			accessToken: "token-2",
			missingScopes: [],
		});
		expect(
			store.db.prepare("SELECT COUNT(*) AS n FROM ploy_identities").get(),
		).toEqual({ n: 1 });
	});

	it("is 404 for a user without a stored token", async () => {
		const { app } = setup({ providers });
		const signup = await app.request(
			"/signup",
			json({ email: "plain@example.com", password: "password123" }),
		);
		const response = await app.request("/provider-token/google", {
			headers: {
				Authorization: `Bearer ${cookieValue(signup, SESSION_COOKIE)}`,
			},
		});
		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({
			code: "provider_not_linked",
		});
	});

	it("adds the token columns to an identities table created before them", async () => {
		const { app, store } = setup();
		store.db.exec(`CREATE TABLE ploy_identities (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			provider TEXT NOT NULL,
			provider_user_id TEXT NOT NULL,
			email TEXT,
			email_verified INTEGER NOT NULL DEFAULT 0,
			profile TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now')),
			UNIQUE (provider, provider_user_id)
		)`);
		await app.request("/config");
		const columns = (
			store.db
				.prepare("SELECT name FROM pragma_table_info('ploy_identities')")
				.all() as { name: string }[]
		).map((column) => column.name);
		expect(columns).toEqual(
			expect.arrayContaining([
				"access_token",
				"refresh_token",
				"token_expires_at",
				"scopes",
			]),
		);
	});
});
describe("provider token refresh concurrency", () => {
	it("serializes rotating refresh grants across route instances", async () => {
		let refreshes = 0;
		const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
			const body = new URLSearchParams(String(init?.body));
			if (body.get("grant_type") === "refresh_token") {
				refreshes++;
				return refreshes === 1
					? Response.json({
							access_token: "fresh",
							refresh_token: "rotated",
							expires_in: 3600,
						})
					: Response.json({ error: "invalid_grant" }, { status: 400 });
			}
			return Response.json({
				id_token: idToken({
					iss: "https://accounts.google.com",
					aud: "google-client",
					sub: "race-user",
					email: "race@example.com",
					email_verified: true,
				}),
				access_token: "old",
				refresh_token: "once-only",
				expires_in: 1,
			});
		});
		const { app, runtime } = setup(
			{
				providers: {
					google: { clientId: "google-client", clientSecret: "secret" },
				},
			},
			{ fetch: fetchMock },
		);
		const signedIn = await googleSignIn(app);
		const headers = {
			Authorization: `Bearer ${cookieValue(signedIn, SESSION_COOKIE)}`,
		};
		const replica = createAuthRoutes({
			resolveRuntime: () => ({ ...runtime }),
		});
		const responses = await Promise.all([
			app.request("/provider-token/google", { headers }),
			replica.request("/provider-token/google", { headers }),
		]);
		expect(responses.map((response) => response.status)).toEqual([200, 200]);
		expect(refreshes).toBe(1);
	});
	it("does not overwrite a new sign-in with an older refresh", async () => {
		const started = deferredSignal();
		const release = deferredSignal();
		let grants = 0;
		const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
			const body = new URLSearchParams(String(init?.body));
			if (body.get("grant_type") === "refresh_token") {
				started.resolve();
				await release.promise;
				return Response.json({
					access_token: "stale-refresh",
					refresh_token: "stale-refresh-token",
					expires_in: 3600,
					scope: "openid",
				});
			}
			return Response.json({
				id_token: idToken({
					iss: "https://accounts.google.com",
					aud: "google-client",
					sub: "race-user",
					email: "race@example.com",
					email_verified: true,
				}),
				access_token: ++grants === 1 ? "old" : "new-consent",
				refresh_token: grants === 1 ? "old-refresh" : "new-refresh",
				expires_in: grants === 1 ? 1 : 3600,
				scope: grants === 1 ? "openid" : "openid calendar",
			});
		});
		const { app } = setup(
			{
				providers: {
					google: { clientId: "google-client", clientSecret: "secret" },
				},
			},
			{ fetch: fetchMock },
		);
		const signedIn = await googleSignIn(app);
		const headers = {
			Authorization: `Bearer ${cookieValue(signedIn, SESSION_COOKIE)}`,
		};
		const pending = app.request("/provider-token/google", { headers });
		await started.promise;
		await googleSignIn(app);
		release.resolve();
		await pending;
		const response = await app.request("/provider-token/google", { headers });
		expect(await response.json()).toMatchObject({
			accessToken: "new-consent",
			scopes: ["openid", "calendar"],
		});
	});
});
function deferredSignal() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
it("refreshes with production stores that only return SELECT rows", async () => {
	const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
		const refreshing =
			new URLSearchParams(String(init?.body)).get("grant_type") ===
			"refresh_token";
		return Response.json({
			id_token: idToken({
				iss: "https://accounts.google.com",
				aud: "google-client",
				sub: "store-user",
				email: "store@example.com",
				email_verified: true,
			}),
			access_token: refreshing ? "fresh" : "old",
			refresh_token: "refresh",
			expires_in: refreshing ? 3600 : 1,
		});
	});
	const { app, runtime } = setup(
		{
			providers: {
				google: { clientId: "google-client", clientSecret: "secret" },
			},
		},
		{ fetch: fetchMock },
	);
	const query = runtime.store.query.bind(runtime.store);
	runtime.store.query = async <T>(sql: string, params?: unknown[]) => {
		const rows = await query<T>(sql, params);
		return /^(SELECT|PRAGMA|EXPLAIN)\b/i.test(sql.trim()) ? rows : [];
	};
	const signedIn = await googleSignIn(app);
	const response = await app.request("/provider-token/google", {
		headers: {
			Authorization: `Bearer ${cookieValue(signedIn, SESSION_COOKIE)}`,
		},
	});
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ accessToken: "fresh" });
});

describe("shared cookie domain", () => {
	const sibling = "https://auth.example.com";

	function sharedSetup() {
		return setup(
			{},
			{
				cookieDomain: "example.com",
				isAllowedAppOrigin: (origin) =>
					origin === "https://app.example.com" || origin === sibling,
			},
		);
	}

	function setCookies(response: Response, name: string): string[] {
		return response.headers
			.getSetCookie()
			.filter((header) => header.startsWith(`${name}=`));
	}

	it("scopes the session cookie to the domain and clears the host-only one", async () => {
		const { app } = sharedSetup();
		const signup = await app.request(
			"/signup",
			json({ email: "a@example.com", password: "password123" }),
		);
		const cookies = setCookies(signup, SESSION_COOKIE);
		expect(cookies).toHaveLength(2);
		expect(cookies[0]).toContain("Max-Age=0");
		expect(cookies[0]).not.toContain("Domain=");
		expect(cookies[1]).toContain("Domain=example.com");
		expect(cookies[1]).toContain("HttpOnly");
	});

	it("clears both cookie scopes on sign-out", async () => {
		const { app } = sharedSetup();
		const signout = await app.request("/signout", json({}));
		const cookies = setCookies(signout, SESSION_COOKIE);
		expect(cookies).toHaveLength(2);
		expect(cookies.every((cookie) => cookie.includes("Max-Age=0"))).toBe(true);
		expect(
			cookies.some((cookie) => cookie.includes("Domain=example.com")),
		).toBe(true);
	});

	it("keeps cookies host-only without a domain", async () => {
		const { app } = setup();
		const signup = await app.request(
			"/signup",
			json({ email: "a@example.com", password: "password123" }),
		);
		const cookies = setCookies(signup, SESSION_COOKIE);
		expect(cookies).toHaveLength(1);
		expect(cookies[0]).not.toContain("Domain=");
	});

	it("scopes flow cookies to the domain", async () => {
		const { app } = sharedSetup();
		const res = await app.request(
			"/passkey/login/options",
			json({}, { Origin: "https://app.example.com" }),
		);
		expect(setCookies(res, FLOW_COOKIE).at(-1)).toContain("Domain=example.com");
	});

	it("uses the cookie domain as the passkey relying party", async () => {
		const { app } = sharedSetup();
		const res = await app.request(
			"/passkey/login/options",
			json({}, { Origin: sibling }),
		);
		expect(res.status).toBe(200);
		const { options } = (await res.json()) as { options: { rpId: string } };
		expect(options.rpId).toBe("example.com");
	});

	it("answers credentialed CORS for sibling origins only", async () => {
		const { app } = sharedSetup();
		const preflight = await app.request("/signin", {
			method: "OPTIONS",
			headers: { Origin: sibling },
		});
		expect(preflight.status).toBe(204);
		expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(sibling);
		expect(preflight.headers.get("Access-Control-Allow-Credentials")).toBe(
			"true",
		);
		expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain(
			"Content-Type",
		);

		const me = await app.request("/me", { headers: { Origin: sibling } });
		expect(me.headers.get("Access-Control-Allow-Origin")).toBe(sibling);

		const foreign = await app.request("/me", {
			headers: { Origin: "https://evil.com" },
		});
		expect(foreign.headers.get("Access-Control-Allow-Origin")).toBeNull();
	});

	it("never answers CORS without a cookie domain", async () => {
		const { app } = setup(
			{},
			{ isAllowedAppOrigin: (origin) => origin === sibling },
		);
		const preflight = await app.request("/signin", {
			method: "OPTIONS",
			headers: { Origin: sibling },
		});
		expect(preflight.headers.get("Access-Control-Allow-Origin")).toBeNull();
	});

	it("redirects to sibling origins the runtime allows", () => {
		const { runtime } = sharedSetup();
		expect(resolveRedirect(runtime, `${sibling}/done`)).toBe(`${sibling}/done`);
		expect(resolveRedirect(runtime, "https://evil.example.org/")).toBe(
			"https://app.example.com/",
		);
	});
});
describe("auth origin isolation", () => {
	it.each(["https://evil.example.com", "https://evil.org", "null"])(
		"rejects simple JSON sign-in from %s before creating a session",
		async (origin) => {
			const { app, store } = setup();
			await app.request(
				"/signup",
				json({ email: "a@example.com", password: "password123" }),
			);
			const response = await app.request("/signin", {
				method: "POST",
				headers: { Origin: origin, "Content-Type": "text/plain" },
				body: JSON.stringify({
					email: "a@example.com",
					password: "password123",
				}),
			});
			expect(response.status).toBe(403);
			expect(response.headers.get("Set-Cookie")).toBeNull();
			expect(
				store.db.prepare("SELECT count(*) AS count FROM ploy_sessions").get(),
			).toMatchObject({ count: 1 });
		},
	);
	it("does not let an untrusted sibling sign out a user", async () => {
		const { app } = setup();
		const signup = await app.request(
			"/signup",
			json({ email: "a@example.com", password: "password123" }),
		);
		const cookie = `${SESSION_COOKIE}=${cookieValue(signup, SESSION_COOKIE)}`;
		const response = await app.request("/signout", {
			method: "POST",
			headers: { Origin: "https://evil.example.com", Cookie: cookie },
		});
		expect(response.status).toBe(403);
		expect(response.headers.get("Set-Cookie")).toBeNull();
		expect(
			(await app.request("/me", { headers: { Cookie: cookie } })).status,
		).toBe(200);
	});
	it("still allows credentialed JSON sign-in from an explicitly shared sibling", async () => {
		const origin = "https://auth.example.com";
		const { app } = setup(
			{},
			{
				cookieDomain: "example.com",
				isAllowedAppOrigin: (candidate) => candidate === origin,
			},
		);
		const response = await app.request(
			"/signup",
			json(
				{ email: "a@example.com", password: "password123" },
				{ Origin: origin },
			),
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
	});
	it("expires host-only flow cookies before starting a domain-scoped flow", async () => {
		const { app } = setup({}, { cookieDomain: "example.com" });
		const response = await app.request(
			"/passkey/login/options",
			json(
				{},
				{
					Origin: "https://app.example.com",
					Cookie: `${FLOW_COOKIE}=stale-host-only-flow`,
				},
			),
		);
		const cookies = response.headers
			.getSetCookie()
			.filter((cookie) => cookie.startsWith(`${FLOW_COOKIE}=`));
		expect(cookies).toHaveLength(2);
		expect(cookies[0]).toContain("Max-Age=0");
		expect(cookies[0]).not.toContain("Domain=");
		expect(cookies[1]).toContain("Domain=example.com");
	});
});
describe("shared session invalidation", () => {
	it("rejects an old shared session when its domain loses trust, including bearer replay", async () => {
		const { app, runtime } = setup({}, { cookieDomain: "example.com" });
		const signup = await app.request(
			"/signup",
			json({ email: "a@example.com", password: "password123" }),
		);
		const active = signup.headers
			.getSetCookie()
			.find(
				(cookie) =>
					cookie.startsWith(`${SESSION_COOKIE}=`) &&
					!cookie.includes("Max-Age=0"),
			)!;
		const token = active.split(";")[0].slice(`${SESSION_COOKIE}=`.length);
		expect(
			(
				await app.request("/me", {
					headers: { Authorization: `Bearer ${token}` },
				})
			).status,
		).toBe(200);
		runtime.cookieDomain = null;
		for (const headers of [
			new Headers({ Cookie: `${SESSION_COOKIE}=${token}` }),
			new Headers({ Authorization: `Bearer ${token}` }),
		]) {
			expect((await app.request("/me", { headers })).status).toBe(401);
		}
	});
});
it("rejects a shared flow after disabling sharing and clears its old cookie scope", async () => {
	const { app, runtime } = setup({}, { cookieDomain: "example.com" });
	const options = await app.request(
		"/passkey/login/options",
		json({}, { Origin: "https://app.example.com" }),
	);
	const cookie = options.headers
		.getSetCookie()
		.find(
			(value) =>
				value.startsWith(`${FLOW_COOKIE}=`) && !value.includes("Max-Age=0"),
		)!
		.split(";")[0];
	runtime.cookieDomain = null;
	const response = await app.request(
		"/passkey/login/verify",
		json({}, { Origin: "https://app.example.com", Cookie: cookie }),
	);
	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "invalid_state" });
	expect(
		response.headers
			.getSetCookie()
			.some(
				(value) =>
					value.includes("Domain=example.com") && value.includes("Max-Age=0"),
			),
	).toBe(true);
});
it("clears a previous shared session on sign-out after disabling sharing", async () => {
	const { app, runtime } = setup({}, { cookieDomain: "example.com" });
	const signup = await app.request(
		"/signup",
		json({ email: "a@example.com", password: "password123" }),
	);
	const cookie = signup.headers
		.getSetCookie()
		.find(
			(value) =>
				value.startsWith(`${SESSION_COOKIE}=`) && !value.includes("Max-Age=0"),
		)!
		.split(";")[0];
	runtime.cookieDomain = null;
	const response = await app.request("/signout", json({}, { Cookie: cookie }));
	expect(response.status).toBe(200);
	expect(
		response.headers
			.getSetCookie()
			.some(
				(value) =>
					value.includes("Domain=example.com") && value.includes("Max-Age=0"),
			),
	).toBe(true);
});
it("keeps cross-site provider form callbacks protected by their signed state", async () => {
	const { app } = setup({
		providers: {
			apple: { clientId: "apple-client", clientSecret: "apple-key" },
		},
	});
	const start = await app.request("/oauth/apple?redirectTo=/welcome");
	expect(start.status).toBe(302);
	const state = new URL(start.headers.get("Location")!).searchParams.get(
		"state",
	)!;
	const cookie = `${FLOW_COOKIE}=${cookieValue(start, FLOW_COOKIE)}`;
	for (const [value, code] of [
		[state, "access_denied"],
		["forged", "invalid_state"],
	]) {
		const response = await app.request("/callback/apple", {
			method: "POST",
			headers: {
				Origin: "https://appleid.apple.com",
				Cookie: cookie,
				"Content-Type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({
				state: value,
				error: "access_denied",
			}).toString(),
		});
		expect(response.status).toBe(302);
		expect(response.headers.get("Location")).toContain(
			`ploy_auth_error=${code}`,
		);
	}
});
it("prefers the shared session over a stale sibling host cookie and revokes it on sign-out", async () => {
	const { app, runtime, store } = setup({}, { cookieDomain: "example.com" });
	await app.request("/config");
	const host = createSessionToken(
		"old",
		"old@example.com",
		runtime.secret,
		3600,
	);
	const shared = createSessionToken(
		"new",
		"new@example.com",
		runtime.secret,
		3600,
		"example.com",
	);
	for (const [id, email, session] of [
		["old", "old@example.com", host],
		["new", "new@example.com", shared],
	] as const) {
		store.db
			.prepare("INSERT INTO ploy_users (id,email) VALUES (?,?)")
			.run(id, email);
		store.db
			.prepare(
				"INSERT INTO ploy_sessions (id,user_id,token_hash,expires_at) VALUES (?,?,?,?)",
			)
			.run(
				session.sessionId,
				id,
				hashToken(session.token),
				session.expiresAt.toISOString(),
			);
	}
	const cookie = `${SESSION_COOKIE}=${host.token}; ${SESSION_COOKIE}=${shared.token}`;
	const me = await app.request("/me", { headers: { Cookie: cookie } });
	expect(await me.json()).toMatchObject({ user: { id: "new" } });
	await app.request("/signout", json({}, { Cookie: cookie }));
	expect(
		(
			await app.request("/me", {
				headers: { Authorization: `Bearer ${shared.token}` },
			})
		).status,
	).toBe(401);
});
it("treats an explicitly revoked domain as authoritative over stale request scope", async () => {
	const { app, runtime, store } = setup(
		{},
		{ cookieDomain: "example.com", validatedCookieDomain: "example.com" },
	);
	await app.request("/config");
	const session = createSessionToken(
		"u",
		"a@example.com",
		runtime.secret,
		3600,
		"example.com",
	);
	store.db
		.prepare("INSERT INTO ploy_users (id,email) VALUES (?,?)")
		.run("u", "a@example.com");
	store.db
		.prepare(
			"INSERT INTO ploy_sessions (id,user_id,token_hash,expires_at) VALUES (?,?,?,?)",
		)
		.run(
			session.sessionId,
			"u",
			hashToken(session.token),
			session.expiresAt.toISOString(),
		);
	runtime.validatedCookieDomain = null;
	expect(
		(
			await app.request("/me", {
				headers: { Authorization: `Bearer ${session.token}` },
			})
		).status,
	).toBe(401);
});
it("expires the previous shared cookie before a host-only sign-in after disabling sharing", async () => {
	const { app, runtime } = setup({}, { cookieDomain: "example.com" });
	const body = { email: "a@example.com", password: "password123" };
	const signup = await app.request("/signup", json(body));
	const old = signup.headers
		.getSetCookie()
		.find(
			(value) =>
				value.startsWith(`${SESSION_COOKIE}=`) && !value.includes("Max-Age=0"),
		)!
		.split(";")[0];
	runtime.cookieDomain = null;
	const signin = await app.request("/signin", json(body, { Cookie: old }));
	expect(signin.status).toBe(200);
	const values = signin.headers
		.getSetCookie()
		.filter((value) => value.startsWith(`${SESSION_COOKIE}=`));
	expect(values[0]).toContain("Domain=example.com");
	expect(values[0]).toContain("Max-Age=0");
	const current = values.at(-1)!;
	expect(current).not.toContain("Domain=");
	expect(
		(await app.request("/me", { headers: { Cookie: current.split(";")[0] } }))
			.status,
	).toBe(200);
});
function providerIntegrationSetup(cookieDomain: string | undefined) {
	const fetchMock = vi.fn<typeof fetch>(() =>
		Promise.resolve(
			Response.json({
				id_token: idToken({
					iss: "https://accounts.google.com",
					aud: "google-client",
					sub: "shared-provider-user",
					email: "provider@example.com",
					email_verified: true,
				}),
				access_token: "provider-user-access",
				refresh_token: "provider-user-refresh",
				expires_in: 3600,
			}),
		),
	);
	return {
		...setup(
			{
				providers: {
					google: { clientId: "google-client", clientSecret: "secret" },
				},
			},
			{ fetch: fetchMock, cookieDomain },
		),
		fetchMock,
	};
}
describe("shared sessions and provider token isolation", () => {
	it.each(["lost-domain", "disabled-sharing", "forged-signature"])(
		"rejects %s before looking up provider credentials",
		async (mode) => {
			const { app, runtime, store, fetchMock } =
				providerIntegrationSetup("example.com");
			const signedIn = await googleSignIn(app);
			let token = cookieValue(signedIn, SESSION_COOKIE)!;
			if (mode === "lost-domain") {
				runtime.validatedCookieDomain = null;
			} else if (mode === "disabled-sharing") {
				runtime.cookieDomain = null;
			} else {
				const parts = token.split(".");
				const payload = JSON.parse(
					Buffer.from(parts[1], "base64url").toString(),
				) as Record<string, unknown>;
				payload.email = "forged@example.com";
				parts[1] = Buffer.from(JSON.stringify(payload)).toString("base64url");
				const forged = parts.join(".");
				store.db
					.prepare(
						"UPDATE ploy_sessions SET token_hash = ? WHERE token_hash = ?",
					)
					.run(hashToken(forged), hashToken(token));
				token = forged;
			}
			const query = vi.spyOn(runtime.store, "query");
			const response = await app.request("/provider-token/google", {
				headers: { Authorization: `Bearer ${token}` },
			});
			expect(response.status).toBe(401);
			expect(
				query.mock.calls.some(([sql]) =>
					/^SELECT id, access_token/.test(sql.trim()),
				),
			).toBe(false);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		},
	);
	it("selects the verified shared user's provider grant over another user's host cookie", async () => {
		const { app, runtime } = providerIntegrationSetup(undefined);
		const host = await app.request(
			"/signup",
			json({ email: "host-user@example.com", password: "host-password" }),
		);
		const hostToken = cookieValue(host, SESSION_COOKIE);
		runtime.cookieDomain = "example.com";
		const shared = await googleSignIn(app);
		const sharedToken = cookieValue(shared, SESSION_COOKIE);
		const response = await app.request("/provider-token/google", {
			headers: {
				Cookie: `${SESSION_COOKIE}=${hostToken}; ${SESSION_COOKIE}=${sharedToken}`,
			},
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			accessToken: "provider-user-access",
		});
	});
});

describe("auth hooks with merged capabilities", () => {
	it("keeps provider credentials out of hooks and does not emit sign-in on token refresh", async () => {
		const events: { name: string; event: object }[] = [];
		const identityToken = idToken({
			iss: "https://accounts.google.com",
			aud: "google-client",
			sub: "hooks-scopes",
			email: "scopes-hooks@example.com",
			email_verified: true,
		});
		const { app, store } = setup(
			{
				sessionExpiry: 3600,
				sessionUpdateAge: 600,
				providers: {
					google: {
						clientId: "google-client",
						clientSecret: "local-placeholder",
					},
				},
			},
			{
				hooks: createAuthHooks({
					call: (name, event) => {
						events.push({ name, event });
						return Promise.resolve(Response.json({ success: true }));
					},
				}),
				fetch: vi.fn<typeof fetch>((_input, init) =>
					Promise.resolve(
						Response.json(
							String(init?.body).includes("grant_type=refresh_token")
								? {
										access_token: "refreshed-fixture",
										expires_in: 3600,
										scope: "openid email",
									}
								: {
										id_token: identityToken,
										access_token: "access-fixture",
										refresh_token: "refresh-fixture",
										expires_in: 1,
										scope: "openid email",
									},
						),
					),
				),
			},
		);
		const response = await googleSignIn(app);
		const token = cookieValue(response, SESSION_COOKIE);
		expect(token).toBeTruthy();
		expect(events).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: "beforeSignUp" }),
				expect.objectContaining({ name: "afterIdentityLinked" }),
				expect.objectContaining({ name: "afterSignIn" }),
			]),
		);
		for (const credential of [
			identityToken,
			token!,
			"access-fixture",
			"refresh-fixture",
		]) {
			expect(JSON.stringify(events)).not.toContain(credential);
		}
		const beforeExpiry = (
			store.db.prepare("SELECT expires_at FROM ploy_sessions").get() as {
				expires_at: string;
			}
		).expires_at;
		events.length = 0;
		travel(601);
		try {
			const refreshed = await app.request("/provider-token/google", {
				headers: { Authorization: `Bearer ${token}` },
			});
			expect(refreshed.status).toBe(200);
			expect(await refreshed.json()).toMatchObject({
				accessToken: "refreshed-fixture",
			});
			const afterExpiry = (
				store.db.prepare("SELECT expires_at FROM ploy_sessions").get() as {
					expires_at: string;
				}
			).expires_at;
			expect(Date.parse(afterExpiry)).toBeGreaterThan(Date.parse(beforeExpiry));
			expect(events).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});
	it("announces shared-domain sign-out once despite a stale host-only cookie", async () => {
		const events: { name: string; event: object }[] = [];
		const { app } = setup(
			{},
			{
				cookieDomain: "example.com",
				validatedCookieDomain: "example.com",
				hooks: createAuthHooks({
					call: (name, event) => {
						events.push({ name, event });
						return Promise.resolve(Response.json({ success: true }));
					},
				}),
			},
		);
		const signup = await app.request(
			"/signup",
			json({ email: "shared-hooks@example.com", password: "password123" }),
		);
		const token = cookieValue(signup, SESSION_COOKIE);
		expect(token).toBeTruthy();
		events.length = 0;
		const headers = {
			Cookie: `${SESSION_COOKIE}=stale; ${SESSION_COOKIE}=${token}`,
		};
		const response = await app.request("/signout", json({}, headers));
		expect(response.status).toBe(200);
		expect(events).toEqual([
			{
				name: "afterSignOut",
				event: expect.objectContaining({ userId: expect.any(String) }),
			},
		]);
		const cookies = response.headers.getSetCookie();
		expect(
			cookies.some((cookie) => cookie.includes("Domain=example.com")),
		).toBe(true);
		expect(cookies.some((cookie) => !cookie.includes("Domain="))).toBe(true);
		await app.request("/signout", json({}, headers));
		expect(events).toHaveLength(1);
	});
});

describe("auth hooks with session renewal and cache", () => {
	it("renews and caches the session without sign-in hooks, but checks a real sign-in", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const start = Date.parse("2026-01-01T00:00:00.000Z");
		vi.setSystemTime(start);
		try {
			const events: { name: string; event: object }[] = [];
			const { app, runtime, store } = setup(
				{
					sessionExpiry: 3600,
					sessionUpdateAge: 600,
					sessionMaxLifetime: null,
					sessionCookieCacheMaxAge: 60,
				},
				{
					cookieDomain: "example.com",
					validatedCookieDomain: "example.com",
					hooks: createAuthHooks({
						call: (name, event) => {
							events.push({ name, event });
							return Promise.resolve(Response.json({ success: true }));
						},
					}),
				},
			);
			const signup = await app.request(
				"/signup",
				json({ email: "renew-hooks@example.com", password: "password123" }),
			);
			const token = cookieValue(signup, SESSION_COOKIE);
			expect(token).toBeTruthy();
			const payload = verifySessionToken(token!, runtime.secret);
			expect(payload?.cookieDomain).toBe("example.com");
			expect(payload!.exp - payload!.iat).toBe(MAX_SESSION_LIFETIME);
			const expiry = () =>
				Date.parse(
					(
						store.db
							.prepare(
								"SELECT expires_at FROM ploy_sessions ORDER BY created_at LIMIT 1",
							)
							.get() as { expires_at: string }
					).expires_at,
				);
			expect(expiry()).toBe(start + 3600 * 1000);
			expect(events).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ name: "beforeSignUp" }),
					expect.objectContaining({ name: "afterSignIn" }),
				]),
			);
			events.length = 0;
			vi.setSystemTime(start + 601 * 1000);
			const renewed = await app.request("/me", {
				headers: { Cookie: `${SESSION_COOKIE}=${token}` },
			});
			expect(renewed.status).toBe(200);
			expect(expiry()).toBe(start + (601 + 3600) * 1000);
			expect(cookieValue(renewed, SESSION_COOKIE)).toBe(token);
			expect(cookieValue(renewed, SESSION_FRESH_COOKIE)).toBe("1");
			const cache = cookieValue(renewed, SESSION_CACHE_COOKIE);
			expect(cache).toBeTruthy();
			const queries = vi.spyOn(store, "query");
			try {
				const cached = await app.request("/me", {
					headers: {
						Cookie: `${SESSION_COOKIE}=${token}; ${SESSION_CACHE_COOKIE}=${cache}; ${SESSION_FRESH_COOKIE}=1`,
					},
				});
				expect(cached.status).toBe(200);
				expect(await cached.json()).toMatchObject({
					user: { email: "renew-hooks@example.com" },
				});
				expect(queries).not.toHaveBeenCalled();
				expect(events).toEqual([]);
			} finally {
				queries.mockRestore();
			}
			const signin = await app.request(
				"/signin",
				json(
					{ email: "renew-hooks@example.com", password: "password123" },
					{ Cookie: `${SESSION_COOKIE}=${token}` },
				),
			);
			expect(signin.status).toBe(200);
			expect(events.map((event) => event.name)).toEqual([
				"beforeSignIn",
				"afterSignIn",
			]);
			expect(events[1]?.event).toMatchObject({
				newUser: false,
				method: "password",
			});
			const next = cookieValue(signin, SESSION_COOKIE);
			expect(next).toBeTruthy();
			expect(next).not.toBe(token);
			for (const credential of [token!, next!, "password123"]) {
				expect(JSON.stringify(events)).not.toContain(credential);
			}
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("shared session eligibility after domain claims", () => {
	it.each([true, false])(
		"keeps pending foreign claims inert and rejects verified claims (serving=%s)",
		async (serving) => {
			const covered: CookieDomainCoverage[] = [
				{
					domain: "app.example.com",
					verified: true,
					serving: true,
					projectId: "victim-project",
					organizationId: "victim-org",
				},
			];
			const policy = () =>
				cookieDomainError({
					domain: "example.com",
					projectId: "victim-project",
					organizationId: "victim-org",
					covered,
					platformDomains: ["deploy.example.net"],
				});
			const events: { name: string; event: object }[] = [];
			const { runtime } = setup(
				{ sessionCookieCacheMaxAge: 60 },
				{
					hooks: createAuthHooks({
						call: (name, event) => {
							events.push({ name, event });
							return Promise.resolve(Response.json({ success: true }));
						},
					}),
				},
			);
			const app = createAuthRoutes({
				resolveRuntime: () => {
					const eligible = policy() === null;
					return {
						...runtime,
						cookieDomain: eligible ? "example.com" : null,
						validatedCookieDomain: eligible ? "example.com" : null,
					};
				},
			});
			expect(policy()).toBeNull();
			const signup = await app.request(
				"/signup",
				json({ email: "claims-hooks@example.com", password: "password123" }),
			);
			const token = cookieValue(signup, SESSION_COOKIE);
			expect(token).toBeTruthy();
			expect(verifySessionToken(token!, runtime.secret)?.cookieDomain).toBe(
				"example.com",
			);
			const warmed = await app.request("/me", {
				headers: { Cookie: `${SESSION_COOKIE}=${token}` },
			});
			expect(warmed.status).toBe(200);
			const cache = cookieValue(warmed, SESSION_CACHE_COOKIE);
			expect(cache).toBeTruthy();
			const cookie = {
				Cookie: `${SESSION_COOKIE}=${token}; ${SESSION_CACHE_COOKIE}=${cache}; ${SESSION_FRESH_COOKIE}=1`,
			};
			const bearer = { Authorization: `Bearer ${token}` };
			expect((await app.request("/me", { headers: bearer })).status).toBe(200);
			events.length = 0;
			const foreign: CookieDomainCoverage = {
				domain: "random.example.com",
				verified: false,
				serving,
				projectId: "foreign-project",
				organizationId: "foreign-org",
			};
			covered.push(foreign);
			const pending = await Promise.all([
				app.request("/me", { headers: cookie }),
				app.request("/me", { headers: bearer }),
			]);
			expect(pending.map((response) => response.status)).toEqual([200, 200]);
			expect(policy()).toBeNull();
			foreign.verified = true;
			expect(policy()).toContain("another organization");
			expect((await app.request("/me", { headers: cookie })).status).toBe(401);
			expect((await app.request("/me", { headers: bearer })).status).toBe(401);
			expect(events).toEqual([]);
		},
	);
});
describe("auth email admission", () => {
	it("shares the strict IP budget across signup and email endpoints before creating users", async () => {
		const { app, inbox, store } = withInbox();
		for (let i = 0; i < 3; i++) {
			expect(
				(
					await app.request(
						"/email/verify/request",
						json({ email: `missing-${i}@example.com` }),
					)
				).status,
			).toBe(200);
		}
		const response = await app.request(
			"/signup",
			signupBody("blocked@example.com"),
		);
		expect(response.status).toBe(429);
		expect(response.headers.get("Retry-After")).toBeTruthy();
		expect(inbox).toHaveLength(0);
		expect(
			store.db.prepare("SELECT count(*) AS count FROM ploy_users").get(),
		).toEqual({ count: 0 });
	});
	it("limits worker calls without an IP instead of skipping email protection", async () => {
		const { app } = withInbox({}, { clientIp: null });
		for (let i = 0; i < 3; i++) {
			expect(
				(
					await app.request(
						"/email/verify/request",
						json({ email: `missing-${i}@example.com` }),
					)
				).status,
			).toBe(200);
		}
		expect(
			(
				await app.request(
					"/password/forgot",
					json({ email: "another@example.com" }),
				)
			).status,
		).toBe(429);
	});
});

describe("sign-in methods", () => {
	async function seeded() {
		const { app, store } = setup();
		const signup = await app.request(
			"/signup",
			json({ email: "ada@example.com", password: "correct horse battery" }),
		);
		const { user: withPassword } = (await signup.json()) as {
			user: { id: string };
		};
		store.db
			.prepare(
				"INSERT INTO ploy_users (id, email, password_hash) VALUES ('social', 'social@example.com', '')",
			)
			.run();
		const identity = store.db.prepare(
			"INSERT INTO ploy_identities (id, user_id, provider, provider_user_id) VALUES (?, 'social', ?, ?)",
		);
		identity.run("i1", "github", "gh-1");
		identity.run("i2", "google", "g-1");
		identity.run("i3", "github", "gh-2");
		store.db
			.prepare(
				"INSERT INTO ploy_passkeys (id, user_id, public_key) VALUES ('pk1', 'social', 'key')",
			)
			.run();
		return { app, passwordUserId: withPassword.id };
	}

	it("reports each known user's methods without a session", async () => {
		const { app, passwordUserId } = await seeded();
		const response = await app.request(
			"/users/sign-in-methods",
			json({ userIds: [passwordUserId, "social", "social", "missing"] }),
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		const { users } = (await response.json()) as {
			users: { userId: string }[];
		};
		expect(users.sort((a, b) => a.userId.localeCompare(b.userId))).toEqual(
			[
				{ userId: passwordUserId, password: true, providers: [], passkeys: 0 },
				{
					userId: "social",
					password: false,
					providers: ["github", "google"],
					passkeys: 1,
				},
			].sort((a, b) => a.userId.localeCompare(b.userId)),
		);
	});

	it("refuses browser traffic", async () => {
		const { app, passwordUserId } = await seeded();
		for (const headers of [
			{ "X-Ploy-Auth-Transport": "browser" } as Record<string, string>,
			{ Origin: "https://app.example.com" },
			{ "Sec-Fetch-Site": "same-origin" },
			{ "X-Forwarded-Host": "app.example.com" },
		]) {
			const response = await app.request(
				"/users/sign-in-methods",
				json({ userIds: [passwordUserId] }, headers),
			);
			expect(response.status).toBe(403);
		}
	});

	it("rejects malformed and oversized requests", async () => {
		const { app } = await seeded();
		for (const userIds of [
			undefined,
			"social",
			[1],
			[""],
			Array.from({ length: 101 }, (_, i) => `u${i}`),
		]) {
			const response = await app.request(
				"/users/sign-in-methods",
				json({ userIds }),
			);
			expect(response.status).toBe(400);
		}
		const empty = await app.request(
			"/users/sign-in-methods",
			json({ userIds: [] }),
		);
		expect(await empty.json()).toEqual({ users: [] });
	});
});

describe("sign-up email restrictions", () => {
	const restricted = { allowPlusAddresses: false, blockDisposableEmails: true };
	const blockedEmailDomains = () =>
		Promise.resolve(["duck.com", "mailinator.com"]);
	const credential = ["restricted", "signup", "2026"].join("-");
	const googleClientKey = ["google", "client", "key"].join("-");

	it("refuses password sign-ups with a plus address or a blocked domain", async () => {
		const { app, store } = setup(restricted, { blockedEmailDomains });
		const plus = await app.request("/signup", signupBody("a+1@gmail.com"));
		expect(plus.status).toBe(400);
		expect(await plus.json()).toMatchObject({
			code: "plus_address_not_allowed",
			message: expect.stringContaining("plus sign") as string,
		});
		for (const email of [
			"me@duck.com",
			"me@DUCK.com",
			"me@eu.mailinator.com",
		]) {
			const blocked = await app.request("/signup", signupBody(email));
			expect(blocked.status).toBe(400);
			expect(await blocked.json()).toMatchObject({
				code: "email_domain_blocked",
			});
		}
		await app.request("/config");
		expect(
			store.db.prepare("SELECT COUNT(*) AS n FROM ploy_users").get(),
		).toEqual({ n: 0 });
		const allowed = await app.request("/signup", signupBody("me@notduck.com"));
		expect(allowed.status).toBe(200);
	});

	it("accepts both once the project turns the restrictions off", async () => {
		const { app } = setup(
			{ allowPlusAddresses: true, blockDisposableEmails: false },
			{ blockedEmailDomains },
		);
		expect(
			(await app.request("/signup", signupBody("a+1@gmail.com"))).status,
		).toBe(200);
		expect(
			(await app.request("/signup", signupBody("me@duck.com"))).status,
		).toBe(200);
	});

	it("checks plus addresses and domains independently", async () => {
		const plusOnly = setup(
			{ allowPlusAddresses: false, blockDisposableEmails: false },
			{ blockedEmailDomains },
		);
		expect(
			(await plusOnly.app.request("/signup", signupBody("me@duck.com"))).status,
		).toBe(200);
		const domainsOnly = setup(
			{ allowPlusAddresses: true, blockDisposableEmails: true },
			{ blockedEmailDomains },
		);
		expect(
			(await domainsOnly.app.request("/signup", signupBody("a+1@gmail.com")))
				.status,
		).toBe(200);
	});

	it("reads the blocked domains only for sign-ups that block them", async () => {
		const loader = vi.fn(blockedEmailDomains);
		const off = setup(
			{ allowPlusAddresses: true, blockDisposableEmails: false },
			{ blockedEmailDomains: loader },
		);
		await off.app.request("/signup", signupBody("a@example.com"));
		await off.app.request(
			"/signin",
			json({ email: "a@example.com", password: credential }),
		);
		expect(loader).not.toHaveBeenCalled();

		const on = setup(restricted, { blockedEmailDomains: loader });
		await on.app.request("/signup", signupBody("b@example.com"));
		expect(loader).toHaveBeenCalled();
	});

	it("still signs in existing accounts on restricted addresses", async () => {
		const { app, runtime } = setup(
			{ allowPlusAddresses: true, blockDisposableEmails: false },
			{ blockedEmailDomains },
		);
		for (const email of ["a+1@gmail.com", "me@duck.com"]) {
			expect(
				(await app.request("/signup", signupBody(email, credential))).status,
			).toBe(200);
		}
		runtime.settings.allowPlusAddresses = false;
		runtime.settings.blockDisposableEmails = true;
		for (const email of ["a+1@gmail.com", "me@duck.com"]) {
			const signin = await app.request(
				"/signin",
				json({ email, password: credential }),
			);
			expect(signin.status).toBe(200);
		}
	});

	it("refuses sign-in links that would create a restricted account", async () => {
		const context = withInbox(
			{ ...restricted, magicLinkEnabled: true },
			{ blockedEmailDomains },
		);
		const res = await context.app.request(
			"/magic-link",
			json({ email: "me@duck.com" }),
		);
		await settle();
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "email_domain_blocked" });
		expect(context.inbox).toHaveLength(0);
	});

	it("refuses a sign-in link sent before the domain was blocked", async () => {
		const context = withInbox(
			{ magicLinkEnabled: true },
			{ blockedEmailDomains },
		);
		await requestMagicLink(context, { email: "me@duck.com" });
		const { token } = lastMagicLink(context);
		context.runtime.settings.blockDisposableEmails = true;
		const verify = await context.app.request(
			"/magic-link/verify",
			verifyForm(token),
		);
		expect(verify.headers.get("Location")).toContain(
			"ploy_auth_error=email_domain_blocked",
		);
		expect(
			context.store.db.prepare("SELECT COUNT(*) AS n FROM ploy_users").get(),
		).toEqual({ n: 0 });
	});

	it("still emails sign-in links to existing accounts on restricted addresses", async () => {
		const context = withInbox(
			{ magicLinkEnabled: true, allowPlusAddresses: true },
			{ blockedEmailDomains },
		);
		await context.app.request("/signup", signupBody("a+1@gmail.com"));
		context.runtime.settings.allowPlusAddresses = false;
		const res = await context.app.request(
			"/magic-link",
			json({ email: "a+1@gmail.com" }),
		);
		await settle();
		expect(res.status).toBe(200);
		expect(context.inbox.some((m) => m.to === "a+1@gmail.com")).toBe(true);
	});

	it("refuses passkey sign-ups with a restricted address", async () => {
		const { app } = setup(restricted, { blockedEmailDomains });
		const res = await app.request(
			"/passkey/register/options",
			json({ email: "a+b@example.com" }, { Origin: "https://app.example.com" }),
		);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({
			code: "plus_address_not_allowed",
		});
	});

	it("refuses social sign-ups on a blocked domain but links existing accounts", async () => {
		const providers = {
			google: { clientId: "google-client", clientSecret: googleClientKey },
		};
		const blocked = setup(
			{ ...restricted, providers },
			{
				blockedEmailDomains,
				fetch: googleFetch({
					sub: "g-blocked",
					email: "me@duck.com",
					email_verified: true,
				}),
			},
		);
		const refused = await googleSignIn(blocked.app);
		expect(refused.headers.get("Location")).toBe(
			"https://app.example.com/welcome?ploy_auth_error=email_domain_blocked",
		);
		expect(
			blocked.store.db.prepare("SELECT COUNT(*) AS n FROM ploy_users").get(),
		).toEqual({ n: 0 });

		const existing = setup(
			{ providers },
			{
				blockedEmailDomains,
				fetch: googleFetch({
					sub: "g-existing",
					email: "me@duck.com",
					email_verified: true,
				}),
			},
		);
		await existing.app.request("/signup", signupBody("me@duck.com"));
		existing.runtime.settings.allowPlusAddresses = false;
		existing.runtime.settings.blockDisposableEmails = true;
		const linked = await googleSignIn(existing.app);
		expect(linked.headers.get("Location")).toBe(
			"https://app.example.com/welcome",
		);
	});
});

describe("sign-up screening", () => {
	const abusive = (ip: string) => Promise.resolve(ip === "203.0.113.4");

	it("refuses the project's blocked domains whatever the disposable setting", async () => {
		const { app } = setup({
			blockDisposableEmails: false,
			blockedEmailDomains: ["competitor.example"],
		});
		for (const email of ["a@competitor.example", "a@EU.competitor.example"]) {
			const refused = await app.request("/signup", signupBody(email));
			expect(refused.status).toBe(400);
			expect(await refused.json()).toMatchObject({
				code: "email_domain_blocked",
			});
		}
		expect(
			(await app.request("/signup", signupBody("a@notcompetitor.example")))
				.status,
		).toBe(200);
	});

	it("asks about disposable mail hosts only while disposable emails are blocked", async () => {
		const isDisposableEmailDomain = vi.fn((domain: string) =>
			Promise.resolve(domain === "fresh-inbox.test"),
		);
		const blockedEmailDomains = () => Promise.resolve(["duck.com"]);
		const on = setup(
			{ blockDisposableEmails: true },
			{ isDisposableEmailDomain, blockedEmailDomains },
		);
		const refused = await on.app.request(
			"/signup",
			signupBody("a@fresh-inbox.test"),
		);
		expect(refused.status).toBe(400);
		expect(await refused.json()).toMatchObject({
			code: "email_domain_blocked",
		});
		expect(isDisposableEmailDomain).toHaveBeenCalledWith("fresh-inbox.test", [
			"duck.com",
		]);

		isDisposableEmailDomain.mockClear();
		const off = setup(
			{ blockDisposableEmails: false },
			{ isDisposableEmailDomain, blockedEmailDomains },
		);
		expect(
			(await off.app.request("/signup", signupBody("a@fresh-inbox.test")))
				.status,
		).toBe(200);
		expect(isDisposableEmailDomain).not.toHaveBeenCalled();
	});

	it("refuses password sign-ups from abusive IPs while the project blocks them", async () => {
		const isAbusiveIp = vi.fn(abusive);
		const on = setup({ blockAbusiveIps: true }, { isAbusiveIp });
		const refused = await on.app.request(
			"/signup",
			signupBody("a@example.com"),
		);
		expect(refused.status).toBe(403);
		expect(await refused.json()).toMatchObject({
			code: "ip_blocked",
			message: expect.stringContaining("different connection") as string,
		});
		expect(isAbusiveIp).toHaveBeenCalledWith("203.0.113.4");
		expect(
			on.store.db.prepare("SELECT COUNT(*) AS n FROM ploy_users").get(),
		).toEqual({ n: 0 });

		const clean = setup(
			{ blockAbusiveIps: true },
			{ isAbusiveIp, clientIp: "198.51.100.7" },
		);
		expect(
			(await clean.app.request("/signup", signupBody("a@example.com"))).status,
		).toBe(200);

		isAbusiveIp.mockClear();
		const off = setup({ blockAbusiveIps: false }, { isAbusiveIp });
		expect(
			(await off.app.request("/signup", signupBody("a@example.com"))).status,
		).toBe(200);
		expect(isAbusiveIp).not.toHaveBeenCalled();
	});

	it("still signs in existing accounts from abusive IPs", async () => {
		const { app, runtime } = setup({}, { isAbusiveIp: abusive });
		await app.request("/signup", signupBody("a@example.com"));
		runtime.settings.blockAbusiveIps = true;
		const signin = await app.request(
			"/signin",
			json({ email: "a@example.com", password: "password123" }),
		);
		expect(signin.status).toBe(200);
	});

	it("refuses sign-in links and passkeys that would create an account from an abusive IP", async () => {
		const context = withInbox(
			{ magicLinkEnabled: true, blockAbusiveIps: true },
			{ isAbusiveIp: abusive },
		);
		const link = await context.app.request(
			"/magic-link",
			json({ email: "a@example.com" }),
		);
		await settle();
		expect(link.status).toBe(403);
		expect(context.inbox).toHaveLength(0);

		const passkey = await context.app.request(
			"/passkey/register/options",
			json({ email: "a@example.com" }, { Origin: "https://app.example.com" }),
		);
		expect(passkey.status).toBe(403);
		expect(await passkey.json()).toMatchObject({ code: "ip_blocked" });
	});

	it("refuses social sign-ups from abusive IPs", async () => {
		const { app, store } = setup(
			{
				blockAbusiveIps: true,
				providers: {
					google: { clientId: "google-client", clientSecret: "google-key" },
				},
			},
			{
				isAbusiveIp: abusive,
				fetch: googleFetch({
					sub: "g-abusive",
					email: "a@example.com",
					email_verified: true,
				}),
			},
		);
		const refused = await googleSignIn(app);
		expect(refused.headers.get("Location")).toBe(
			"https://app.example.com/welcome?ploy_auth_error=ip_blocked",
		);
		expect(
			store.db.prepare("SELECT COUNT(*) AS n FROM ploy_users").get(),
		).toEqual({ n: 0 });
	});

	it("refuses to verify a new address from an abusive IP", async () => {
		const { app, inbox, runtime, store } = withInbox(
			{},
			{ isAbusiveIp: abusive },
		);
		await app.request("/signup", signupBody("a@example.com"));
		runtime.settings.blockAbusiveIps = true;
		const link = linkIn(inbox[0]);
		const refused = await app.request(routeOf(link));
		expect(refused.headers.get("Location")).toBe(
			"https://app.example.com/welcome?ploy_auth_error=ip_blocked",
		);
		expect(
			store.db.prepare("SELECT email_verified FROM ploy_users").get(),
		).toEqual({ email_verified: 0 });

		runtime.clientIp = "198.51.100.7";
		const verified = await app.request(routeOf(link));
		expect(verified.headers.get("Location")).toBe(
			"https://app.example.com/welcome?ploy_auth_status=email_verified",
		);
	});
});

describe("allowed sign-up emails", () => {
	const abusive = () => Promise.resolve(true);

	it("lets listed addresses and domains past every sign-up screen", async () => {
		const { app } = setup(
			{
				allowPlusAddresses: false,
				blockDisposableEmails: true,
				blockAbusiveIps: true,
				blockedEmailDomains: ["corp.example"],
				allowedSignupEmails: ["a+1@duck.com", "@corp.example"],
			},
			{
				isAbusiveIp: abusive,
				blockedEmailDomains: () => Promise.resolve(["duck.com"]),
				isDisposableEmailDomain: () => Promise.resolve(true),
			},
		);
		for (const email of ["a+1@duck.com", "bob@corp.example"]) {
			expect((await app.request("/signup", signupBody(email))).status).toBe(
				200,
			);
		}
		const other = await app.request("/signup", signupBody("c@corp2.example"));
		expect(other.status).toBe(400);
	});

	it("lets a listed address verify from an abusive IP", async () => {
		const { app, inbox, runtime, store } = withInbox(
			{},
			{ isAbusiveIp: abusive },
		);
		await app.request("/signup", signupBody("a@example.com"));
		runtime.settings.blockAbusiveIps = true;
		runtime.settings.allowedSignupEmails = ["a@example.com"];
		const verified = await app.request(routeOf(linkIn(inbox[0])));
		expect(verified.headers.get("Location")).toBe(
			"https://app.example.com/welcome?ploy_auth_status=email_verified",
		);
		expect(
			store.db.prepare("SELECT email_verified FROM ploy_users").get(),
		).toEqual({ email_verified: 1 });
	});
});

describe("admin user management", () => {
	async function seededUsers() {
		const context = withInbox({}, { isAbusiveIp: () => Promise.resolve(true) });
		for (const email of ["old@example.com", "new@example.com", "a_b@x.com"]) {
			await context.app.request("/signup", signupBody(email));
			await settle();
		}
		const ids = Object.fromEntries(
			(
				context.store.db.prepare("SELECT id, email FROM ploy_users").all() as {
					id: string;
					email: string;
				}[]
			).map((row) => [row.email, row.id]),
		);
		context.store.db
			.prepare("UPDATE ploy_users SET created_at = ? WHERE email = ?")
			.run("2026-01-01 00:00:00", "old@example.com");
		// The dashboard admin's own address, not the sign-ups'.
		context.runtime.clientIp = "198.51.100.20";
		return { ...context, ids };
	}

	it("lists users newest first with their sign-in methods, searchable", async () => {
		const { runtime } = await seededUsers();
		const page = await listAuthUsersForAdmin(runtime, { limit: 2, offset: 0 });
		expect(page.hasMore).toBe(true);
		expect(page.users).toHaveLength(2);
		expect(page.users[0]).toMatchObject({
			emailVerified: false,
			screeningExempt: false,
			signInMethods: ["password"],
		});
		const rest = await listAuthUsersForAdmin(runtime, { limit: 2, offset: 2 });
		expect(rest).toMatchObject({
			hasMore: false,
			users: [{ email: "old@example.com" }],
		});
		const found = await listAuthUsersForAdmin(runtime, {
			search: "A_B",
			limit: 10,
			offset: 0,
		});
		expect(found.users.map((user) => user.email)).toEqual(["a_b@x.com"]);
		const literal = await listAuthUsersForAdmin(runtime, {
			search: "_",
			limit: 10,
			offset: 0,
		});
		expect(literal.users.map((user) => user.email)).toEqual(["a_b@x.com"]);
	});

	it("resends the verification email and exempts the user from IP screening", async () => {
		const { runtime, inbox, ids, app, store } = await seededUsers();
		inbox.length = 0;
		expect(
			await sendVerificationEmailAsAdmin(runtime, ids["new@example.com"]),
		).toBe("sent");
		expect(inbox).toHaveLength(1);
		expect(inbox[0]).toMatchObject({
			to: "new@example.com",
			subject: "Verify your email for Test App",
		});
		runtime.settings.blockAbusiveIps = true;
		const verified = await app.request(routeOf(linkIn(inbox[0])));
		expect(verified.headers.get("Location")).toContain(
			"ploy_auth_status=email_verified",
		);
		expect(
			store.db
				.prepare(
					"SELECT email_verified, screening_exempt FROM ploy_users WHERE email = ?",
				)
				.get("new@example.com"),
		).toEqual({ email_verified: 1, screening_exempt: 1 });
		expect(
			await sendVerificationEmailAsAdmin(runtime, ids["new@example.com"]),
		).toBe("already_verified");
		expect(await sendVerificationEmailAsAdmin(runtime, "missing")).toBe(
			"not_found",
		);
	});

	it("reports when the project cannot send email", async () => {
		const { runtime, ids } = await seededUsers();
		runtime.email = null;
		expect(
			await sendVerificationEmailAsAdmin(runtime, ids["new@example.com"]),
		).toBe("email_unavailable");
	});

	it("applies the email rate limits", async () => {
		const { runtime, ids } = await seededUsers();
		const send = () =>
			sendVerificationEmailAsAdmin(runtime, ids["old@example.com"]);
		await send();
		await send();
		await expect(send()).rejects.toMatchObject({ status: 429 });
	});

	it("marks an email verified and announces it", async () => {
		const after = vi.fn(() => Promise.resolve());
		const { runtime, ids, store } = await seededUsers();
		runtime.hooks = {
			before: () => Promise.resolve({ allow: true, message: null }),
			after,
		};
		expect(
			await markEmailVerifiedAsAdmin(runtime, ids["new@example.com"]),
		).toBe("verified");
		expect(
			store.db
				.prepare("SELECT email_verified FROM ploy_users WHERE email = ?")
				.get("new@example.com"),
		).toEqual({ email_verified: 1 });
		expect(after).toHaveBeenCalledWith(
			"afterEmailVerified",
			expect.objectContaining({
				user: expect.objectContaining({
					email: "new@example.com",
					emailVerified: true,
				}) as unknown,
			}),
		);
		expect(
			await markEmailVerifiedAsAdmin(runtime, ids["new@example.com"]),
		).toBe("already_verified");
	});
});

describe("binding sign-in client IP", () => {
	it("limits server-side sign-ins per forwarded client IP", async () => {
		const { app } = setup();
		const attempt = (email: string, clientIp: string) =>
			app.request(
				"/signin",
				json({
					email,
					password: "wrong-password",
					transport: "token",
					clientIp,
				}),
			);
		for (let i = 0; i < 30; i++) {
			expect((await attempt(`a-${i}@example.com`, "198.51.100.1")).status).toBe(
				401,
			);
		}
		expect((await attempt("a-last@example.com", "198.51.100.1")).status).toBe(
			429,
		);
		expect((await attempt("b-0@example.com", "198.51.100.2")).status).toBe(401);
	});

	it("canonicalizes the forwarded client IP and keys IPv6 on its /64", async () => {
		const { app } = setup();
		const attempt = (email: string, clientIp: string) =>
			app.request(
				"/signin",
				json({
					email,
					password: "wrong-password",
					transport: "token",
					clientIp,
				}),
			);
		// Textual variants of one IPv4 address share its bucket.
		for (let i = 0; i < 15; i++) {
			expect(
				(await attempt(`v4-${i}@example.com`, "198.51.100.3")).status,
			).toBe(401);
			expect(
				(await attempt(`m-${i}@example.com`, " ::ffff:198.51.100.3 ")).status,
			).toBe(401);
		}
		expect((await attempt("v4-last@example.com", "198.51.100.3")).status).toBe(
			429,
		);
		// Rotating through one /64 does not escape the limit.
		for (let i = 0; i < 30; i++) {
			expect(
				(
					await attempt(
						`v6-${i}@example.com`,
						`2001:DB8:1:2::${(i + 1).toString(16)}`,
					)
				).status,
			).toBe(401);
		}
		expect(
			(await attempt("v6-last@example.com", "2001:db8:1:2:abcd::1")).status,
		).toBe(429);
		// Another /64 has its own bucket.
		expect(
			(await attempt("v6-other@example.com", "2001:db8:1:3::1")).status,
		).toBe(401);
	});

	it("ignores a forwarded client IP that is not one address", async () => {
		const { app, runtime } = setup();
		const attempt = (email: string, clientIp: string) =>
			app.request(
				"/signin",
				json({
					email,
					password: "wrong-password",
					transport: "token",
					clientIp,
				}),
			);
		// Falls back to the calling worker's address (runtime.clientIp).
		for (let i = 0; i < 30; i++) {
			expect(
				(await attempt(`x-${i}@example.com`, `198.51.100.${i}:443`)).status,
			).toBe(401);
		}
		expect((await attempt("x-last@example.com", "203.0.113.4")).status).toBe(
			429,
		);
		expect(runtime.clientIp).toBe("203.0.113.4");
	});

	it("keys proxied IPv6 clients on their /64", async () => {
		const { app, runtime } = setup();
		const attempt = (email: string) =>
			app.request("/signin", json({ email, password: "wrong-password" }));
		for (let i = 0; i < 30; i++) {
			runtime.clientIp = `2001:db8:5:6::${(i + 1).toString(16)}`;
			expect((await attempt(`p-${i}@example.com`)).status).toBe(401);
		}
		runtime.clientIp = "2001:db8:5:6:ffff::1";
		expect((await attempt("p-last@example.com")).status).toBe(429);
		runtime.clientIp = "2001:db8:5:7::1";
		expect((await attempt("p-other@example.com")).status).toBe(401);
	});

	it("keys auth email limits on the IPv6 /64", async () => {
		const limiter = createMemoryRateLimiter();
		const send = (ip: string, n: number) =>
			checkAuthEmailRateLimit(limiter, "s", ip, `e-${n}@example.com`);
		// emailBurstPerIp: 3 per 15 minutes.
		for (let i = 0; i < 3; i++) {
			expect((await send(`2001:db8:9:9::${i + 1}`, i)).allowed).toBe(true);
		}
		expect((await send("2001:db8:9:9::ff", 3)).allowed).toBe(false);
		expect((await send("2001:db8:9:a::1", 4)).allowed).toBe(true);
		expect((await send("::ffff:198.51.100.9", 5)).allowed).toBe(true);
	});

	it("ignores a client IP sent by a browser", async () => {
		const { app } = setup();
		const attempt = (email: string, clientIp: string) =>
			app.request(
				"/signin",
				json(
					{ email, password: "wrong-password", clientIp },
					{ Origin: "https://app.example.com" },
				),
			);
		for (let i = 0; i < 30; i++) {
			expect(
				(await attempt(`c-${i}@example.com`, `198.51.100.${i + 10}`)).status,
			).toBe(401);
		}
		expect((await attempt("c-last@example.com", "198.51.100.99")).status).toBe(
			429,
		);
	});
});

describe("unknown client IP", () => {
	it("applies per-IP limits through one unknown bucket instead of skipping them", async () => {
		const { app } = setup({}, { clientIp: null });
		const attempt = (email: string) =>
			app.request("/signin", json({ email, password: "wrong-password" }));
		for (let i = 0; i < 30; i++) {
			expect((await attempt(`u-${i}@example.com`)).status).toBe(401);
		}
		expect((await attempt("u-last@example.com")).status).toBe(429);
	});
});
