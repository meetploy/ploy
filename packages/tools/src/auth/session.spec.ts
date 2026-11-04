import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMemoryRateLimiter } from "./rate-limit.js";
import { createAuthRoutes } from "./routes.js";
import { PLOY_AUTH_TABLES } from "./schema.js";
import { planSessionRefresh, sessionLifetime } from "./session.js";
import {
	MAX_SESSION_LIFETIME,
	SESSION_CACHE_COOKIE,
	SESSION_COOKIE,
	SESSION_FRESH_COOKIE,
	verifySessionToken,
} from "./tokens.js";

import type { AuthSettings, AuthRuntime } from "./types.js";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const HOUR = 3600;

function settings(overrides: Partial<AuthSettings> = {}): AuthSettings {
	return {
		passwordEnabled: true,
		passkeyEnabled: false,
		magicLinkEnabled: false,
		emailCodeEnabled: false,
		allowSignups: true,
		requireName: false,
		sessionExpiry: HOUR,
		sessionUpdateAge: 600,
		requireEmailVerification: false,
		providers: {},
		...overrides,
	};
}

function setup(
	overrides: Partial<AuthSettings> = {},
	runtimeOverrides: Partial<AuthRuntime> = {},
) {
	const db = new DatabaseSync(":memory:");
	const mutationQueries: string[] = [];
	const app = createAuthRoutes({
		resolveRuntime: () => ({
			scope: `session-${Math.random()}`,
			store: {
				query: <T>(sql: string, params: unknown[] = []) => {
					// Match the production adapter, including mutation RETURNING statements.
					if (!/^(SELECT|PRAGMA|EXPLAIN)\b/i.test(sql.trim())) {
						mutationQueries.push(sql);
						db.prepare(sql).run(...(params as SQLInputValue[]));
						return Promise.resolve([] as T[]);
					}
					return Promise.resolve(
						db.prepare(sql).all(...(params as SQLInputValue[])) as T[],
					);
				},
				execute: (sql: string, params: unknown[] = []) => {
					db.prepare(sql).run(...(params as SQLInputValue[]));
					return Promise.resolve();
				},
				exec: (sql: string) => {
					db.exec(sql);
					return Promise.resolve();
				},
			},
			tables: PLOY_AUTH_TABLES,
			secret: "test-secret",
			settings: settings(overrides),
			authBaseUrl: "https://app.example.com/_ploy/auth",
			appOrigin: "https://app.example.com",
			isAllowedAppOrigin: (origin) => origin === "https://app.example.com",
			clientIp: "203.0.113.4",
			secureCookies: true,
			rateLimiter: createMemoryRateLimiter(),
			rpName: "Test App",
			...runtimeOverrides,
		}),
	});
	const expiresAt = () =>
		Date.parse(
			(
				db.prepare("SELECT expires_at FROM ploy_sessions").get() as {
					expires_at: string;
				}
			).expires_at,
		);
	return { app, db, expiresAt, mutationQueries };
}

function cookies(response: Response): Record<string, string> {
	return Object.fromEntries(
		response.headers.getSetCookie().map((header) => {
			const [name, ...rest] = header.split("=");
			return [name, rest.join("=")];
		}),
	);
}

function cookieValue(response: Response, name: string): string | undefined {
	return cookies(response)[name]?.split(";")[0];
}

function maxAge(response: Response, name: string): number | undefined {
	const match = /Max-Age=(\d+)/.exec(cookies(response)[name] ?? "");
	return match ? Number(match[1]) : undefined;
}

async function signUp(app: ReturnType<typeof setup>["app"]) {
	const response = await app.request("/signup", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ email: "ada@example.com", password: "password123" }),
	});
	expect(response.status).toBe(200);
	return response;
}

function me(
	app: ReturnType<typeof setup>["app"],
	cookie: Record<string, string | undefined>,
) {
	return app.request("/me", {
		headers: {
			Cookie: Object.entries(cookie)
				.filter(([, value]) => value !== undefined)
				.map(([name, value]) => `${name}=${value}`)
				.join("; "),
		},
	});
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(T0);
});

afterEach(() => {
	vi.useRealTimers();
});

describe("planSessionRefresh", () => {
	const session = {
		expiresAt: T0 + HOUR * 1000,
		createdAt: T0,
		tokenExpiresAt: T0 + MAX_SESSION_LIFETIME * 1000,
	};

	it("extends only once the expiry was last set more than updateAge ago", () => {
		expect(planSessionRefresh(settings(), session, T0 + 599_000)).toEqual({
			expiresAt: session.expiresAt,
			refreshed: false,
			nextRefreshAt: T0 + 600_000,
		});
		expect(planSessionRefresh(settings(), session, T0 + 600_000)).toEqual({
			expiresAt: T0 + 600_000 + HOUR * 1000,
			refreshed: true,
			nextRefreshAt: T0 + 1_200_000,
		});
	});

	it("never extends past the lifetime cap or the token's expiry", () => {
		const capped = settings({ sessionMaxLifetime: 5000 });
		expect(planSessionRefresh(capped, session, T0 + 3_000_000)).toMatchObject({
			expiresAt: T0 + 5_000_000,
			refreshed: true,
			nextRefreshAt: T0 + 5_000_000,
		});
		expect(
			planSessionRefresh(
				settings(),
				{ ...session, tokenExpiresAt: session.expiresAt },
				T0 + 3_000_000,
			),
		).toMatchObject({ refreshed: false, nextRefreshAt: session.expiresAt });
	});

	it("keeps a fixed expiry when updateAge is 0", () => {
		const fixed = settings({ sessionUpdateAge: 0 });
		expect(sessionLifetime(fixed)).toBe(HOUR);
		expect(planSessionRefresh(fixed, session, T0 + 3_000_000)).toEqual({
			expiresAt: session.expiresAt,
			refreshed: false,
			nextRefreshAt: session.expiresAt,
		});
	});
});

describe("sliding sessions", () => {
	it("extends a used session and re-issues the cookie, writing once per updateAge", async () => {
		const { app, expiresAt } = setup();
		const signup = await signUp(app);
		const token = cookieValue(signup, SESSION_COOKIE);
		expect(maxAge(signup, SESSION_COOKIE)).toBe(HOUR);
		expect(maxAge(signup, SESSION_FRESH_COOKIE)).toBe(600);

		vi.setSystemTime(T0 + 300_000);
		const early = await me(app, { [SESSION_COOKIE]: token });
		expect(early.status).toBe(200);
		expect(cookieValue(early, SESSION_COOKIE)).toBe(token);
		expect(maxAge(early, SESSION_COOKIE)).toBe(3300);
		expect(maxAge(early, SESSION_FRESH_COOKIE)).toBe(300);
		expect(expiresAt()).toBe(T0 + HOUR * 1000);

		vi.setSystemTime(T0 + 700_000);
		const due = await me(app, { [SESSION_COOKIE]: token });
		expect(cookieValue(due, SESSION_COOKIE)).toBe(token);
		expect(maxAge(due, SESSION_COOKIE)).toBe(HOUR);
		expect(maxAge(due, SESSION_FRESH_COOKIE)).toBe(600);
		expect(expiresAt()).toBe(T0 + 700_000 + HOUR * 1000);

		vi.setSystemTime(T0 + 750_000);
		const fresh = await me(app, {
			[SESSION_COOKIE]: token,
			[SESSION_FRESH_COOKIE]: "1",
		});
		expect(fresh.headers.getSetCookie()).toEqual([]);

		vi.setSystemTime(T0 + 4_000_000);
		expect((await me(app, { [SESSION_COOKIE]: token })).status).toBe(200);
	});

	it("extends Bearer sessions without setting cookies", async () => {
		const { app, expiresAt } = setup();
		const token = cookieValue(await signUp(app), SESSION_COOKIE);
		vi.setSystemTime(T0 + 700_000);
		const response = await app.request("/me", {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(response.status).toBe(200);
		expect(response.headers.getSetCookie()).toEqual([]);
		expect(expiresAt()).toBe(T0 + 700_000 + HOUR * 1000);
	});

	it("keeps an absolute expiry when refreshing is off", async () => {
		const { app } = setup({ sessionUpdateAge: 0 });
		const signup = await signUp(app);
		const token = cookieValue(signup, SESSION_COOKIE);
		expect(maxAge(signup, SESSION_FRESH_COOKIE)).toBe(HOUR);

		vi.setSystemTime(T0 + 3_500_000);
		const used = await me(app, { [SESSION_COOKIE]: token });
		expect(used.status).toBe(200);
		expect(cookieValue(used, SESSION_COOKIE)).toBe(token);
		expect(maxAge(used, SESSION_COOKIE)).toBe(100);

		vi.setSystemTime(T0 + 3_700_000);
		const expired = await me(app, { [SESSION_COOKIE]: token });
		expect(expired.status).toBe(401);
		expect(cookieValue(expired, SESSION_COOKIE)).toBe("");
	});

	it("signs users out at the maximum session age however active", async () => {
		const { app } = setup({ sessionMaxLifetime: 5000 });
		const token = cookieValue(await signUp(app), SESSION_COOKIE);
		vi.setSystemTime(T0 + 3_000_000);
		const capped = await me(app, { [SESSION_COOKIE]: token });
		expect(maxAge(capped, SESSION_COOKIE)).toBe(2000);
		expect(maxAge(capped, SESSION_FRESH_COOKIE)).toBe(2000);
		vi.setSystemTime(T0 + 5_001_000);
		expect((await me(app, { [SESSION_COOKIE]: token })).status).toBe(401);
	});

	it("rejects revoked sessions even when their expiry is extended", async () => {
		const { app, db } = setup();
		const token = cookieValue(await signUp(app), SESSION_COOKIE);
		db.exec("UPDATE ploy_sessions SET revoked = 1");
		vi.setSystemTime(T0 + 700_000);
		expect((await me(app, { [SESSION_COOKIE]: token })).status).toBe(401);
	});
});

describe("session cookie cache", () => {
	it("answers /me from the cache until it expires, then sees revocation", async () => {
		const { app, db } = setup({ sessionCookieCacheMaxAge: 60 });
		const token = cookieValue(await signUp(app), SESSION_COOKIE);
		const first = await me(app, { [SESSION_COOKIE]: token });
		const cache = cookieValue(first, SESSION_CACHE_COOKIE);
		expect(cache).toBeTruthy();
		expect(maxAge(first, SESSION_CACHE_COOKIE)).toBe(60);

		db.exec("UPDATE ploy_sessions SET revoked = 1");
		const cached = await me(app, {
			[SESSION_COOKIE]: token,
			[SESSION_CACHE_COOKIE]: cache,
		});
		expect(cached.status).toBe(200);
		expect(await cached.json()).toMatchObject({
			user: { email: "ada@example.com" },
		});
		expect((await me(app, { [SESSION_COOKIE]: token })).status).toBe(401);

		vi.setSystemTime(T0 + 61_000);
		expect(
			(
				await me(app, {
					[SESSION_COOKIE]: token,
					[SESSION_CACHE_COOKIE]: cache,
				})
			).status,
		).toBe(401);
	});

	it("ignores a cache minted for another session and clears it on sign-out", async () => {
		const { app } = setup({ sessionCookieCacheMaxAge: 60 });
		const token = cookieValue(await signUp(app), SESSION_COOKIE);
		const cache = cookieValue(
			await me(app, { [SESSION_COOKIE]: token }),
			SESSION_CACHE_COOKIE,
		);
		const other = cookieValue(
			await app.request("/signin", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					email: "ada@example.com",
					password: "password123",
				}),
			}),
			SESSION_COOKIE,
		);
		const mismatched = await me(app, {
			[SESSION_COOKIE]: other,
			[SESSION_CACHE_COOKIE]: cache,
		});
		expect(cookieValue(mismatched, SESSION_CACHE_COOKIE)).not.toBe(cache);

		const signout = await app.request("/signout", {
			method: "POST",
			headers: {
				Cookie: `${SESSION_COOKIE}=${token}; ${SESSION_CACHE_COOKIE}=${cache}; ${SESSION_FRESH_COOKIE}=1`,
			},
		});
		expect(cookieValue(signout, SESSION_CACHE_COOKIE)).toBe("");
		expect(cookieValue(signout, SESSION_FRESH_COOKIE)).toBe("");
	});

	it("does not cache when disabled", async () => {
		const { app } = setup();
		const token = cookieValue(await signUp(app), SESSION_COOKIE);
		const response = await me(app, { [SESSION_COOKIE]: token });
		expect(cookieValue(response, SESSION_CACHE_COOKIE)).toBeUndefined();
	});
});

describe("session renewal integration", () => {
	it("renews the browser cookie after a binding already extended the database session", async () => {
		const { app, expiresAt } = setup();
		const token = cookieValue(await signUp(app), SESSION_COOKIE);
		vi.setSystemTime(T0 + 700_000);
		await app.request("/me", { headers: { Authorization: `Bearer ${token}` } });
		vi.setSystemTime(T0 + 750_000);
		const response = await me(app, { [SESSION_COOKIE]: token });
		expect(maxAge(response, SESSION_COOKIE)).toBe(3550);
		expect(expiresAt()).toBe(T0 + 4_300_000);
	});
	it("does not let the cookie cache hide the refresh until the session has expired", async () => {
		const { app } = setup({
			sessionExpiry: 300,
			sessionUpdateAge: 60,
			sessionCookieCacheMaxAge: 600,
		});
		const token = cookieValue(await signUp(app), SESSION_COOKIE);
		const first = await me(app, { [SESSION_COOKIE]: token });
		expect(maxAge(first, SESSION_CACHE_COOKIE)).toBe(60);
		vi.setSystemTime(T0 + 60_000);
		const renewed = await me(app, {
			[SESSION_COOKIE]: token,
			[SESSION_CACHE_COOKIE]: cookieValue(first, SESSION_CACHE_COOKIE),
		});
		expect(maxAge(renewed, SESSION_COOKIE)).toBe(300);
	});
	it("rejects the cached user at the exact database expiry", async () => {
		const { app } = setup({
			sessionUpdateAge: 0,
			sessionCookieCacheMaxAge: 600,
		});
		const token = cookieValue(await signUp(app), SESSION_COOKIE);
		vi.setSystemTime(T0 + 3_590_000);
		const first = await me(app, { [SESSION_COOKIE]: token });
		vi.setSystemTime(T0 + 3_600_000);
		expect(
			(
				await me(app, {
					[SESSION_COOKIE]: token,
					[SESSION_CACHE_COOKIE]: cookieValue(first, SESSION_CACHE_COOKIE),
				})
			).status,
		).toBe(401);
	});
});

it("renews with remote adapters that return no mutation rows or execute metadata", async () => {
	const { app, expiresAt, mutationQueries } = setup();
	const token = cookieValue(await signUp(app), SESSION_COOKIE);
	vi.setSystemTime(T0 + 700_000);
	const response = await app.request("/me", {
		headers: { Authorization: `Bearer ${token}` },
	});
	expect(response.status).toBe(200);
	expect(expiresAt()).toBe(T0 + 4_300_000);
	expect(mutationQueries).toEqual([]);
});

describe("shared sliding sessions", () => {
	it.each([null, 7200])(
		"preserves the signed domain, idle lifetime and token ceiling through refresh (%s)",
		async (lifetimeCap) => {
			const { app } = setup(
				{ sessionCookieCacheMaxAge: 120, sessionMaxLifetime: lifetimeCap },
				{ cookieDomain: "example.com", validatedCookieDomain: "example.com" },
			);
			const signup = await signUp(app);
			const token = cookieValue(signup, SESSION_COOKIE)!;
			expect(verifySessionToken(token, "test-secret")).toMatchObject({
				cookieDomain: "example.com",
				exp: T0 / 1000 + (lifetimeCap ?? MAX_SESSION_LIFETIME),
			});
			expect(maxAge(signup, SESSION_COOKIE)).toBe(HOUR);
			expect(cookies(signup)[SESSION_FRESH_COOKIE]).toContain(
				"Domain=example.com",
			);
			vi.setSystemTime(T0 + 700_000);
			const response = await me(app, { [SESSION_COOKIE]: token });
			expect(response.status).toBe(200);
			for (const name of [
				SESSION_COOKIE,
				SESSION_CACHE_COOKIE,
				SESSION_FRESH_COOKIE,
			]) {
				expect(cookies(response)[name]).toContain("Domain=example.com");
			}
			expect(cookieValue(response, SESSION_COOKIE)).toBe(token);
		},
	);
	it.each([null, "other.example.com"])(
		"rejects cache after domain changes to %s and clears its old scope",
		async (domain) => {
			const runtime: Partial<AuthRuntime> = {
				cookieDomain: "example.com",
				validatedCookieDomain: "example.com",
			};
			const { app } = setup({ sessionCookieCacheMaxAge: 120 }, runtime);
			const token = cookieValue(await signUp(app), SESSION_COOKIE);
			const cached = await me(app, { [SESSION_COOKIE]: token });
			runtime.cookieDomain = null;
			runtime.validatedCookieDomain = domain;
			const response = await me(app, {
				[SESSION_COOKIE]: token,
				[SESSION_CACHE_COOKIE]: cookieValue(cached, SESSION_CACHE_COOKIE),
				[SESSION_FRESH_COOKIE]: "1",
			});
			expect(response.status).toBe(401);
			for (const name of [SESSION_CACHE_COOKIE, SESSION_FRESH_COOKIE]) {
				expect(
					response.headers
						.getSetCookie()
						.some(
							(v) =>
								v.startsWith(`${name}=`) &&
								v.includes("Domain=example.com") &&
								v.includes("Max-Age=0"),
						),
				).toBe(true);
			}
		},
	);
	it("honors authoritative null before accepting cache even with a stale request domain", async () => {
		const runtime: Partial<AuthRuntime> = {
			cookieDomain: "example.com",
			validatedCookieDomain: "example.com",
		};
		const { app } = setup({ sessionCookieCacheMaxAge: 120 }, runtime);
		const token = cookieValue(await signUp(app), SESSION_COOKIE);
		const cached = await me(app, { [SESSION_COOKIE]: token });
		runtime.validatedCookieDomain = null;
		expect(
			(
				await me(app, {
					[SESSION_COOKIE]: token,
					[SESSION_CACHE_COOKIE]: cookieValue(cached, SESSION_CACHE_COOKIE),
				})
			).status,
		).toBe(401);
	});
	it("keeps legacy host-only tokens and all their companion cookies host-only", async () => {
		const runtime: Partial<AuthRuntime> = {
			cookieDomain: null,
			validatedCookieDomain: null,
		};
		const { app } = setup({ sessionCookieCacheMaxAge: 120 }, runtime);
		const token = cookieValue(await signUp(app), SESSION_COOKIE)!;
		runtime.cookieDomain = "example.com";
		runtime.validatedCookieDomain = "example.com";
		vi.setSystemTime(T0 + 700_000);
		const response = await me(app, { [SESSION_COOKIE]: token });
		expect(response.status).toBe(200);
		for (const name of [
			SESSION_COOKIE,
			SESSION_CACHE_COOKIE,
			SESSION_FRESH_COOKIE,
		]) {
			expect(cookies(response)[name]).not.toContain("Domain=");
		}
		expect(
			verifySessionToken(cookieValue(response, SESSION_COOKIE)!, "test-secret")
				?.cookieDomain,
		).toBeUndefined();
	});
	it("clears host-only and shared companions on sign-out", async () => {
		const { app } = setup(
			{ sessionCookieCacheMaxAge: 120 },
			{ cookieDomain: "example.com", validatedCookieDomain: "example.com" },
		);
		const token = cookieValue(await signUp(app), SESSION_COOKIE);
		const cached = await me(app, { [SESSION_COOKIE]: token });
		const response = await app.request("/signout", {
			method: "POST",
			headers: {
				Cookie: `${SESSION_COOKIE}=${token}; ${SESSION_CACHE_COOKIE}=${cookieValue(cached, SESSION_CACHE_COOKIE)}; ${SESSION_FRESH_COOKIE}=1`,
			},
		});
		for (const name of [SESSION_CACHE_COOKIE, SESSION_FRESH_COOKIE]) {
			const values = response.headers
				.getSetCookie()
				.filter((v) => v.startsWith(`${name}=`));
			expect(
				values.some(
					(v) => v.includes("Max-Age=0") && v.includes("Domain=example.com"),
				),
			).toBe(true);
			expect(
				values.some((v) => v.includes("Max-Age=0") && !v.includes("Domain=")),
			).toBe(true);
		}
	});
	it("synchronizes a shared session despite old host-only session/cache/freshness shadows", async () => {
		const runtime: Partial<AuthRuntime> = {
			cookieDomain: null,
			validatedCookieDomain: null,
		};
		const { app } = setup({ sessionCookieCacheMaxAge: 120 }, runtime);
		const old = cookieValue(await signUp(app), SESSION_COOKIE);
		const oldCache = cookieValue(
			await me(app, { [SESSION_COOKIE]: old }),
			SESSION_CACHE_COOKIE,
		);
		runtime.cookieDomain = "example.com";
		runtime.validatedCookieDomain = "example.com";
		const signin = await app.request("/signin", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				email: "ada@example.com",
				password: "password123",
			}),
		});
		const token = cookieValue(signin, SESSION_COOKIE);
		const cached = cookieValue(
			await me(app, { [SESSION_COOKIE]: token }),
			SESSION_CACHE_COOKIE,
		);
		const response = await app.request("/me", {
			headers: {
				Cookie: `${SESSION_COOKIE}=${old}; ${SESSION_COOKIE}=${token}; ${SESSION_FRESH_COOKIE}=1; ${SESSION_FRESH_COOKIE}=1; ${SESSION_CACHE_COOKIE}=${oldCache}; ${SESSION_CACHE_COOKIE}=${cached}`,
			},
		});
		expect(response.status).toBe(200);
		expect(cookieValue(response, SESSION_COOKIE)).toBe(token);
		for (const name of [SESSION_CACHE_COOKIE, SESSION_FRESH_COOKIE]) {
			expect(cookies(response)[name]).toContain("Domain=example.com");
			expect(
				response.headers
					.getSetCookie()
					.some(
						(v) =>
							v.startsWith(`${name}=`) &&
							v.includes("Max-Age=0") &&
							!v.includes("Domain="),
					),
			).toBe(true);
		}
	});
	it("validates binding refresh without a browser origin and emits no cookies", async () => {
		const runtime: Partial<AuthRuntime> = {
			cookieDomain: "example.com",
			validatedCookieDomain: "example.com",
		};
		const { app } = setup({}, runtime);
		const token = cookieValue(await signUp(app), SESSION_COOKIE);
		runtime.cookieDomain = null;
		runtime.appOrigin = null;
		runtime.authBaseUrl = null;
		vi.setSystemTime(T0 + 700_000);
		const response = await app.request("/me", {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(response.status).toBe(200);
		expect(response.headers.getSetCookie()).toEqual([]);
		runtime.validatedCookieDomain = null;
		expect(
			(
				await app.request("/me", {
					headers: { Authorization: `Bearer ${token}` },
				})
			).status,
		).toBe(401);
	});
});

it.each([null, "sub.example.com"])(
	"clears prior shared companions when signing in under new scope %s",
	async (domain) => {
		const runtime: Partial<AuthRuntime> = {
			cookieDomain: "example.com",
			validatedCookieDomain: "example.com",
		};
		const { app } = setup({ sessionCookieCacheMaxAge: 120 }, runtime);
		const token = cookieValue(await signUp(app), SESSION_COOKIE);
		const cached = cookieValue(
			await me(app, { [SESSION_COOKIE]: token }),
			SESSION_CACHE_COOKIE,
		);
		runtime.cookieDomain = domain;
		runtime.validatedCookieDomain = domain;
		if (domain) {
			runtime.authBaseUrl = `https://app.${domain}/_ploy/auth`;
		}
		const response = await app.request("/signin", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: `${SESSION_COOKIE}=${token}; ${SESSION_CACHE_COOKIE}=${cached}; ${SESSION_FRESH_COOKIE}=1`,
			},
			body: JSON.stringify({
				email: "ada@example.com",
				password: "password123",
			}),
		});
		expect(response.status).toBe(200);
		for (const name of [SESSION_CACHE_COOKIE, SESSION_FRESH_COOKIE]) {
			expect(
				response.headers
					.getSetCookie()
					.some(
						(v) =>
							v.startsWith(`${name}=`) &&
							v.includes("Domain=example.com") &&
							v.includes("Max-Age=0"),
					),
			).toBe(true);
		}
		const fresh = cookies(response)[SESSION_FRESH_COOKIE];
		if (domain) {
			expect(fresh).toContain(`Domain=${domain}`);
		} else {
			expect(fresh).not.toContain("Domain=");
		}
		expect(
			verifySessionToken(cookieValue(response, SESSION_COOKIE)!, "test-secret")
				?.cookieDomain,
		).toBe(domain ?? undefined);
	},
);
