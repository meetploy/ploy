import { generateKeyPairSync } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearJwksCache, sha256Hex } from "./id-token.js";
import { createTestIssuer, nowSeconds } from "./id-token.test-support.js";
import { createMemoryRateLimiter } from "./rate-limit.js";
import { createAuthRoutes } from "./routes.js";
import { PLOY_AUTH_TABLES } from "./schema.js";
import { SESSION_COOKIE, verifySessionToken } from "./tokens.js";

import type { NativeSessionTokens } from "./token-sessions.js";
import type { AuthRuntime, AuthSettings, AuthStore } from "./types.js";

const GOOGLE_WEB = "web.apps.googleusercontent.com";
const GOOGLE_IOS = "ios.apps.googleusercontent.com";
const APPLE_SERVICES = "ai.example.web";
const APPLE_BUNDLE = "ai.example.app";
const APPLE_KEY = generateKeyPairSync("ec", { namedCurve: "P-256" })
	.privateKey.export({ format: "pem", type: "pkcs8" })
	.toString();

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

interface ProviderCall {
	url: string;
	body: URLSearchParams;
}

function setup(
	settings: Partial<AuthSettings> = {},
	options: { appleTokenStatus?: number } = {},
) {
	clearJwksCache();
	const issuer = createTestIssuer();
	const store = sqliteStore();
	const calls: ProviderCall[] = [];
	const warnings: string[] = [];
	const fetchFn = (async (
		input: string | URL | Request,
		init?: RequestInit,
	) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url.endsWith("/certs") || url.endsWith("/auth/keys")) {
			return await issuer.fetch(input, init);
		}
		const body = new URLSearchParams(String(init?.body ?? ""));
		calls.push({ url, body });
		if (url === "https://appleid.apple.com/auth/token") {
			if (options.appleTokenStatus && options.appleTokenStatus !== 200) {
				return new Response(JSON.stringify({ error: "invalid_grant" }), {
					status: options.appleTokenStatus,
				});
			}
			return Response.json({
				access_token: "apple-access",
				refresh_token: "apple-refresh",
				expires_in: 3600,
				id_token: issuer.token({
					iss: "https://appleid.apple.com",
					aud: body.get("client_id"),
					sub: "apple-sub",
				}),
			});
		}
		return new Response(null, { status: 200 });
	}) as typeof fetch;
	const runtime: AuthRuntime = {
		scope: `native-${++scopeCounter}`,
		store,
		tables: PLOY_AUTH_TABLES,
		secret: "test-secret",
		settings: {
			passwordEnabled: true,
			passkeyEnabled: false,
			magicLinkEnabled: false,
			emailCodeEnabled: false,
			allowSignups: true,
			requireName: false,
			sessionExpiry: 7 * 24 * 3600,
			sessionUpdateAge: 24 * 3600,
			requireEmailVerification: false,
			providers: {
				google: {
					clientId: GOOGLE_WEB,
					clientSecret: "google-secret",
					authorizedParties: [GOOGLE_IOS],
				},
				apple: {
					clientId: APPLE_SERVICES,
					clientSecret: APPLE_KEY,
					teamId: "TEAM123456",
					keyId: "KEY1234567",
					audiences: [APPLE_BUNDLE],
				},
			},
			...settings,
		},
		authBaseUrl: "https://app.example.com/_ploy/auth",
		appOrigin: "https://app.example.com",
		isAllowedAppOrigin: (origin) => origin === "https://app.example.com",
		clientIp: null,
		secureCookies: true,
		rateLimiter: createMemoryRateLimiter(),
		rpName: "Test App",
		fetch: fetchFn,
		onWarning: (message) => warnings.push(message),
	};
	const app = createAuthRoutes({ resolveRuntime: () => runtime });
	return { app, runtime, store, issuer, calls, warnings };
}

function post(body: unknown, headers: Record<string, string> = {}) {
	return {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify(body),
	};
}

function googleToken(
	issuer: ReturnType<typeof createTestIssuer>,
	claims: Record<string, unknown> = {},
) {
	const now = nowSeconds();
	return issuer.token({
		iss: "https://accounts.google.com",
		aud: GOOGLE_WEB,
		azp: GOOGLE_IOS,
		sub: "google-sub",
		email: "ada@gmail.com",
		email_verified: true,
		name: "Ada",
		iat: now,
		exp: now + 3600,
		...claims,
	});
}

function appleToken(
	issuer: ReturnType<typeof createTestIssuer>,
	claims: Record<string, unknown> = {},
) {
	const now = nowSeconds();
	return issuer.token({
		iss: "https://appleid.apple.com",
		aud: APPLE_BUNDLE,
		sub: "apple-sub",
		email: "x1@privaterelay.appleid.com",
		is_private_email: "true",
		iat: now,
		exp: now + 600,
		nonce: sha256Hex("raw-nonce"),
		...claims,
	});
}

interface SignInResponse {
	user: {
		id: string;
		email: string;
		emailVerified: boolean;
		metadata: unknown;
	};
	newUser: boolean;
	session: NativeSessionTokens;
}

async function me(app: ReturnType<typeof setup>["app"], token: string) {
	return await app.request("/me", {
		headers: { Authorization: `Bearer ${token}` },
	});
}

async function refresh(app: ReturnType<typeof setup>["app"], token: string) {
	return await app.request(
		"/token",
		post({ grant_type: "refresh_token", refresh_token: token }),
	);
}

afterEach(() => {
	vi.useRealTimers();
});

describe("native ID-token sign-in", () => {
	let env: ReturnType<typeof setup>;

	beforeEach(() => {
		env = setup();
	});

	it("creates the user and returns a token pair without a cookie", async () => {
		const response = await env.app.request(
			"/oauth/google/id-token",
			post({ idToken: googleToken(env.issuer) }),
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(response.headers.getSetCookie()).toEqual([]);
		const body = (await response.json()) as SignInResponse;
		expect(body.newUser).toBe(true);
		expect(body.user).toMatchObject({
			email: "ada@gmail.com",
			emailVerified: true,
			metadata: { name: "Ada" },
		});
		const payload = verifySessionToken(body.session.accessToken, "test-secret");
		expect(payload?.exp).toBe(
			Math.floor(Date.parse(body.session.accessExpiresAt) / 1000),
		);
		expect(payload!.exp - payload!.iat).toBe(3600);
		expect(body.session.refreshToken).toMatch(/^ploy_rt_/);
		expect((await me(env.app, body.session.accessToken)).status).toBe(200);
	});

	it("accepts a cached Google token again without a nonce", async () => {
		// Google's SDKs return the same ID token for up to its lifetime.
		const idToken = googleToken(env.issuer, { iat: nowSeconds() - 30 * 60 });
		const first = await env.app.request(
			"/oauth/google/id-token",
			post({ idToken }),
		);
		expect(first.status).toBe(200);
		const again = await env.app.request(
			"/oauth/google/id-token",
			post({ idToken }),
		);
		expect(again.status).toBe(200);
		expect(((await again.json()) as SignInResponse).newUser).toBe(false);
	});

	it("keeps Google tokens with a nonce fresh and single-use", async () => {
		const idToken = googleToken(env.issuer, { nonce: "n-1" });
		const first = await env.app.request(
			"/oauth/google/id-token",
			post({ idToken, nonce: "n-1" }),
		);
		expect(first.status).toBe(200);
		const replay = await env.app.request(
			"/oauth/google/id-token",
			post({ idToken, nonce: "n-1" }),
		);
		expect(replay.status).toBe(401);
		expect(await replay.json()).toMatchObject({ code: "id_token_replayed" });

		const cached = await env.app.request(
			"/oauth/google/id-token",
			post({
				idToken: googleToken(env.issuer, {
					nonce: "n-2",
					iat: nowSeconds() - 30 * 60,
				}),
				nonce: "n-2",
			}),
		);
		expect(await cached.json()).toMatchObject({ code: "id_token_expired" });
	});

	it("keeps Google tokens single-use when a nonce is required", async () => {
		const strict = setup({
			providers: {
				google: {
					clientId: GOOGLE_WEB,
					clientSecret: "google-secret",
					authorizedParties: [GOOGLE_IOS],
					requireNonce: true,
				},
			},
		});
		const cached = await strict.app.request(
			"/oauth/google/id-token",
			post({ idToken: googleToken(strict.issuer) }),
		);
		expect(await cached.json()).toMatchObject({ code: "nonce_required" });
	});

	it("refuses a replayed Apple token", async () => {
		const idToken = appleToken(env.issuer);
		await env.app.request(
			"/oauth/apple/id-token",
			post({ idToken, nonce: "raw-nonce" }),
		);
		const replay = await env.app.request(
			"/oauth/apple/id-token",
			post({ idToken, nonce: "raw-nonce" }),
		);
		expect(replay.status).toBe(401);
		expect(await replay.json()).toMatchObject({ code: "id_token_replayed" });
	});

	it("refuses forged tokens and wrong audiences", async () => {
		const other = createTestIssuer(env.issuer.kid);
		const forged = await env.app.request(
			"/oauth/google/id-token",
			post({ idToken: googleToken(other) }),
		);
		expect(forged.status).toBe(401);
		const wrongAzp = await env.app.request(
			"/oauth/google/id-token",
			post({ idToken: googleToken(env.issuer, { azp: "evil" }) }),
		);
		expect(await wrongAzp.json()).toMatchObject({ code: "invalid_audience" });
		const unknown = await env.app.request(
			"/oauth/github/id-token",
			post({ idToken: googleToken(env.issuer) }),
		);
		expect(unknown.status).toBe(404);
	});

	it("creates verified Google accounts on custom domains but never links them by email", async () => {
		const created = await env.app.request(
			"/oauth/google/id-token",
			post({
				idToken: googleToken(env.issuer, {
					sub: "custom-1",
					email: "ada@example.com",
				}),
			}),
		);
		expect(((await created.json()) as SignInResponse).user.emailVerified).toBe(
			true,
		);

		await env.app.request(
			"/signup",
			post({ email: "grace@example.com", password: "correct horse" }),
		);
		const taken = await env.app.request(
			"/oauth/google/id-token",
			post({
				idToken: googleToken(env.issuer, {
					sub: "custom-2",
					email: "grace@example.com",
				}),
			}),
		);
		expect(taken.status).toBe(409);
		expect(await taken.json()).toMatchObject({ code: "account_exists" });
	});

	it("applies the client-supplied Apple name only to a new account", async () => {
		const first = (await (
			await env.app.request(
				"/oauth/apple/id-token",
				post({
					idToken: appleToken(env.issuer),
					nonce: "raw-nonce",
					name: "  Ada \n Lovelace ",
				}),
			)
		).json()) as SignInResponse;
		expect(first.user.metadata).toEqual({ name: "Ada Lovelace" });
		expect(first.user.emailVerified).toBe(true);

		const second = (await (
			await env.app.request(
				"/oauth/apple/id-token",
				post({
					idToken: appleToken(env.issuer, { iat: nowSeconds() - 1 }),
					nonce: "raw-nonce",
					name: "Mallory",
				}),
			)
		).json()) as SignInResponse;
		expect(second.newUser).toBe(false);
		expect(second.user.metadata).toEqual({ name: "Ada Lovelace" });
	});

	it("links only from a fresh session and never steals an identity", async () => {
		const signup = await env.app.request(
			"/signup",
			post({ email: "grace@example.com", password: "correct horse" }),
		);
		const cookie = signup.headers
			.getSetCookie()
			.find((c) => c.startsWith(`${SESSION_COOKIE}=`))!
			.split(";")[0]
			.slice(SESSION_COOKIE.length + 1);
		const { user: grace } = (await signup.json()) as SignInResponse;

		const linked = (await (
			await env.app.request(
				"/oauth/google/id-token",
				post({
					idToken: googleToken(env.issuer, { email: "g@other.example" }),
					link: { sessionToken: cookie },
				}),
			)
		).json()) as SignInResponse;
		expect(linked.user.id).toBe(grace.id);

		env.store.db
			.prepare("UPDATE ploy_sessions SET created_at = ?")
			.run(new Date(Date.now() - 11 * 60 * 1000).toISOString());
		const stale = await env.app.request(
			"/oauth/google/id-token",
			post({
				idToken: googleToken(env.issuer, { sub: "other-sub" }),
				link: { sessionToken: cookie },
			}),
		);
		expect(stale.status).toBe(403);
		expect(await stale.json()).toMatchObject({ code: "reauth_required" });

		const other = await env.app.request(
			"/signup",
			post({ email: "eve@example.com", password: "correct horse" }),
		);
		const otherCookie = other.headers
			.getSetCookie()
			.find((c) => c.startsWith(`${SESSION_COOKIE}=`))!
			.split(";")[0]
			.slice(SESSION_COOKIE.length + 1);
		const stolen = await env.app.request(
			"/oauth/google/id-token",
			post({
				idToken: googleToken(env.issuer, { iat: nowSeconds() - 2 }),
				link: { sessionToken: otherCookie },
			}),
		);
		expect(stolen.status).toBe(409);
		expect(await stolen.json()).toMatchObject({ code: "identity_in_use" });
	});

	it("links to no session that ended while it was read", async () => {
		const signup = await env.app.request(
			"/signup",
			post({ email: "grace@example.com", password: "correct horse" }),
		);
		const cookie = signup.headers
			.getSetCookie()
			.find((c) => c.startsWith(`${SESSION_COOKIE}=`))!
			.split(";")[0]
			.slice(SESSION_COOKIE.length + 1);
		const { query } = env.store;
		env.store.query = async <T>(sql: string, params?: unknown[]) => {
			const rows = await query<T>(sql, params);
			if (sql.startsWith("SELECT id, user_id, revoked")) {
				env.store.db.prepare("UPDATE ploy_sessions SET revoked = 1").run();
			}
			return rows;
		};

		const link = await env.app.request(
			"/oauth/google/id-token",
			post({
				idToken: googleToken(env.issuer),
				link: { sessionToken: cookie },
			}),
		);

		expect(link.status).toBe(401);
		expect(
			env.store.db.prepare("SELECT COUNT(*) AS n FROM ploy_identities").get(),
		).toEqual({ n: 0 });
	});
});

describe("native token pairs", () => {
	async function signIn(env: ReturnType<typeof setup>) {
		const response = await env.app.request(
			"/oauth/google/id-token",
			post({ idToken: googleToken(env.issuer) }),
		);
		return ((await response.json()) as SignInResponse).session;
	}

	it("rotates the refresh token and retires the old access token", async () => {
		const env = setup();
		const first = await signIn(env);
		const response = await refresh(env.app, first.refreshToken);
		expect(response.status).toBe(200);
		const { session: second } = (await response.json()) as {
			session: NativeSessionTokens;
		};
		expect(second.refreshToken).not.toBe(first.refreshToken);
		expect((await me(env.app, first.accessToken)).status).toBe(401);
		expect((await me(env.app, second.accessToken)).status).toBe(200);
		const third = await refresh(env.app, second.refreshToken);
		expect(third.status).toBe(200);
	});

	it("returns the same successor to a retry within the grace window", async () => {
		const env = setup();
		const first = await signIn(env);
		const a = (await (await refresh(env.app, first.refreshToken)).json()) as {
			session: NativeSessionTokens;
		};
		const b = (await (await refresh(env.app, first.refreshToken)).json()) as {
			session: NativeSessionTokens;
		};
		expect(b.session).toEqual(a.session);
		expect((await me(env.app, a.session.accessToken)).status).toBe(200);
	});

	it("revokes the whole session when a used refresh token comes back later", async () => {
		const env = setup();
		const first = await signIn(env);
		const { session: second } = (await (
			await refresh(env.app, first.refreshToken)
		).json()) as { session: NativeSessionTokens };
		env.store.db
			.prepare(
				"UPDATE ploy_refresh_tokens SET used_at = ? WHERE used_at IS NOT NULL",
			)
			.run(new Date(Date.now() - 11_000).toISOString());
		const reuse = await refresh(env.app, first.refreshToken);
		expect(reuse.status).toBe(401);
		expect(await reuse.json()).toMatchObject({ code: "refresh_token_reused" });
		expect((await me(env.app, second.accessToken)).status).toBe(401);
		expect((await refresh(env.app, second.refreshToken)).status).toBe(401);
	});

	it("keeps the session after the access token expires", async () => {
		const env = setup({ accessTokenTtl: 300 });
		const first = await signIn(env);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 301_000);
		expect((await me(env.app, first.accessToken)).status).toBe(401);
		const renewed = await refresh(env.app, first.refreshToken);
		expect(renewed.status).toBe(200);
	});

	it("ends the session at the idle timeout and the absolute maximum", async () => {
		const env = setup({
			sessionExpiry: 3600,
			sessionUpdateAge: 600,
			sessionMaxLifetime: 7200,
		});
		const first = await signIn(env);
		vi.useFakeTimers({ toFake: ["Date"] });
		const start = Date.now();
		vi.setSystemTime(start + 3000_000);
		const { session: second } = (await (
			await refresh(env.app, first.refreshToken)
		).json()) as { session: NativeSessionTokens };
		expect(Date.parse(second.refreshExpiresAt)).toBeLessThanOrEqual(
			start + 7200_000 + 1000,
		);
		vi.setSystemTime(start + 3000_000 + 3601_000);
		expect((await refresh(env.app, second.refreshToken)).status).toBe(401);
	});

	it("revokes a session by an expired access token", async () => {
		const env = setup({ accessTokenTtl: 300 });
		const session = await signIn(env);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 301_000);
		await env.app.request(
			"/token/revoke",
			post({ token: session.accessToken }),
		);
		expect((await refresh(env.app, session.refreshToken)).status).toBe(401);
	});

	it("does not treat an unfinished rotation as theft", async () => {
		const env = setup();
		const first = await signIn(env);
		// A rotation that claimed the token but never stored its successor.
		env.store.db
			.prepare(
				"UPDATE ploy_refresh_tokens SET used_at = ?, successor = 'pending:x'",
			)
			.run(new Date(Date.now() - 60_000).toISOString());
		const retry = await refresh(env.app, first.refreshToken);
		expect(retry.status).toBe(401);
		expect(await retry.json()).toMatchObject({ code: "invalid_grant" });
		expect((await me(env.app, first.accessToken)).status).toBe(200);
	});

	it("revokes a session by its refresh or access token", async () => {
		const env = setup();
		const session = await signIn(env);
		const revoke = await env.app.request(
			"/token/revoke",
			post({ token: session.refreshToken }),
		);
		expect(revoke.status).toBe(200);
		expect((await me(env.app, session.accessToken)).status).toBe(401);
		expect((await refresh(env.app, session.refreshToken)).status).toBe(401);
		const unknown = await env.app.request(
			"/token/revoke",
			post({ token: "ploy_rt_unknown" }),
		);
		expect(unknown.status).toBe(200);
	});

	it("issues token pairs to server code for password sign-in and by user ID", async () => {
		const env = setup();
		const signup = (await (
			await env.app.request(
				"/signup",
				post({ email: "ada@example.com", password: "correct horse" }),
			)
		).json()) as SignInResponse;
		const signin = await env.app.request(
			"/signin",
			post({
				email: "ada@example.com",
				password: "correct horse",
				transport: "token",
			}),
		);
		expect(signin.headers.getSetCookie()).toEqual([]);
		const body = (await signin.json()) as SignInResponse;
		expect((await me(env.app, body.session.accessToken)).status).toBe(200);

		// A native app reaches the route through the public proxy.
		const native = await env.app.request(
			"/signin",
			post(
				{
					email: "ada@example.com",
					password: "correct horse",
					transport: "token",
				},
				{ "X-Ploy-Auth-Transport": "browser" },
			),
		);
		expect(native.status).toBe(200);
		const browser = await env.app.request(
			"/signin",
			post(
				{
					email: "ada@example.com",
					password: "correct horse",
					transport: "token",
				},
				{ Origin: "https://app.example.com" },
			),
		);
		expect(browser.status).toBe(403);

		const issued = await env.app.request(
			"/sessions",
			post({ userId: signup.user.id }),
		);
		expect(issued.status).toBe(200);
		const browserIssue = await env.app.request(
			"/sessions",
			post({ userId: signup.user.id }, { Origin: "https://app.example.com" }),
		);
		expect(browserIssue.status).toBe(403);
	});
});

describe("Sign in with Apple compliance", () => {
	it("exchanges the authorization code with the bundle ID and revokes it on delete", async () => {
		const env = setup();
		const response = await env.app.request(
			"/oauth/apple/id-token",
			post({
				idToken: appleToken(env.issuer),
				nonce: "raw-nonce",
				authorizationCode: "native-code",
			}),
		);
		expect(response.status).toBe(200);
		const { user } = (await response.json()) as SignInResponse;
		const exchange = env.calls.find((c) => c.url.endsWith("/auth/token"));
		expect(exchange?.body.get("client_id")).toBe(APPLE_BUNDLE);
		expect(exchange?.body.get("code")).toBe("native-code");

		const identities = await env.app.request("/identities", {
			headers: {
				Authorization: `Bearer ${
					(
						(await (
							await env.app.request("/sessions", post({ userId: user.id }))
						).json()) as SignInResponse
					).session.accessToken
				}`,
			},
		});
		expect(await identities.json()).toMatchObject({
			identities: [{ provider: "apple", hasProviderRefreshToken: true }],
		});

		const deleted = await env.app.request(
			"/users/delete",
			post({ userId: user.id, revokeProviderTokens: true }),
		);
		expect(await deleted.json()).toMatchObject({
			success: true,
			revokedProviders: ["apple"],
		});
		const revoke = env.calls.find((c) => c.url.endsWith("/auth/revoke"));
		expect(revoke?.body.get("client_id")).toBe(APPLE_BUNDLE);
		expect(revoke?.body.get("token")).toBe("apple-refresh");
		expect(revoke?.body.get("token_type_hint")).toBe("refresh_token");
		expect(
			env.store.db.prepare("SELECT COUNT(*) AS n FROM ploy_users").get(),
		).toEqual({ n: 0 });
	});

	it("still signs in when the code exchange fails", async () => {
		const env = setup({}, { appleTokenStatus: 400 });
		const response = await env.app.request(
			"/oauth/apple/id-token",
			post({
				idToken: appleToken(env.issuer),
				nonce: "raw-nonce",
				authorizationCode: "bad-code",
			}),
		);
		expect(response.status).toBe(200);
		expect(env.warnings).toEqual(["Apple authorization code exchange failed"]);
	});

	it("revokes sessions and the identity on consent-revoked notifications", async () => {
		const env = setup();
		const { session } = (await (
			await env.app.request(
				"/oauth/apple/id-token",
				post({ idToken: appleToken(env.issuer), nonce: "raw-nonce" }),
			)
		).json()) as SignInResponse;
		const forged = await env.app.request(
			"/apple/notifications",
			post({
				payload: createTestIssuer(env.issuer.kid).token({
					iss: "https://appleid.apple.com",
					aud: APPLE_BUNDLE,
					iat: nowSeconds(),
					events: JSON.stringify({ type: "consent-revoked", sub: "apple-sub" }),
				}),
			}),
		);
		expect(forged.status).toBe(401);
		expect((await me(env.app, session.accessToken)).status).toBe(200);

		const notification = await env.app.request(
			"/apple/notifications",
			post({
				payload: env.issuer.token({
					iss: "https://appleid.apple.com",
					aud: APPLE_BUNDLE,
					iat: nowSeconds() - 3600,
					jti: "event-1",
					events: JSON.stringify({
						type: "consent-revoked",
						sub: "apple-sub",
						event_time: Date.now(),
					}),
				}),
			}),
		);
		expect(await notification.json()).toEqual({ success: true });
		expect((await me(env.app, session.accessToken)).status).toBe(401);
		expect((await refresh(env.app, session.refreshToken)).status).toBe(401);
		expect(
			env.store.db.prepare("SELECT COUNT(*) AS n FROM ploy_identities").get(),
		).toEqual({ n: 0 });
	});

	it("updates the identity on email-disabled notifications", async () => {
		const env = setup();
		await env.app.request(
			"/oauth/apple/id-token",
			post({ idToken: appleToken(env.issuer), nonce: "raw-nonce" }),
		);
		await env.app.request(
			"/apple/notifications",
			post({
				payload: env.issuer.token({
					iss: "https://appleid.apple.com",
					aud: APPLE_BUNDLE,
					iat: nowSeconds(),
					events: {
						type: "email-disabled",
						sub: "apple-sub",
						email: "x1@privaterelay.appleid.com",
						event_time: Date.now(),
					},
				}),
			}),
		);
		expect(
			env.store.db.prepare("SELECT email_verified FROM ploy_identities").get(),
		).toEqual({ email_verified: 0 });
	});

	it("lets Apple retry a notification whose processing failed", async () => {
		const env = setup();
		const { session } = (await (
			await env.app.request(
				"/oauth/apple/id-token",
				post({ idToken: appleToken(env.issuer), nonce: "raw-nonce" }),
			)
		).json()) as SignInResponse;
		const payload = env.issuer.token({
			iss: "https://appleid.apple.com",
			aud: APPLE_BUNDLE,
			iat: nowSeconds(),
			events: JSON.stringify({
				type: "consent-revoked",
				sub: "apple-sub",
				event_time: Date.now(),
			}),
		});
		const execute = env.store.execute;
		env.store.execute = (sql, params) =>
			sql.startsWith(`UPDATE ${PLOY_AUTH_TABLES.sessions} SET revoked = 1`)
				? Promise.reject(new Error("database unavailable"))
				: execute(sql, params);
		const failed = await env.app.request(
			"/apple/notifications",
			post({ payload }),
		);
		expect(failed.status).toBe(500);
		expect((await me(env.app, session.accessToken)).status).toBe(200);

		env.store.execute = execute;
		const retry = await env.app.request(
			"/apple/notifications",
			post({ payload }),
		);
		expect(retry.status).toBe(200);
		expect((await me(env.app, session.accessToken)).status).toBe(401);
		expect(
			env.store.db.prepare("SELECT COUNT(*) AS n FROM ploy_identities").get(),
		).toEqual({ n: 0 });
	});

	it("reports the event failure when releasing the notification also fails", async () => {
		const env = setup();
		await env.app.request(
			"/oauth/apple/id-token",
			post({ idToken: appleToken(env.issuer), nonce: "raw-nonce" }),
		);
		const execute = env.store.execute;
		env.store.execute = (sql, params) => {
			if (
				sql.startsWith(`UPDATE ${PLOY_AUTH_TABLES.sessions} SET revoked = 1`)
			) {
				return Promise.reject(new Error("revoke failed"));
			}
			if (
				sql.startsWith(
					`DELETE FROM ${PLOY_AUTH_TABLES.tokens} WHERE token_hash`,
				)
			) {
				return Promise.reject(new Error("release failed"));
			}
			return execute(sql, params);
		};
		const errors: unknown[] = [];
		env.app.onError((error, c) => {
			errors.push(error);
			return c.text("Internal Server Error", 500);
		});
		const response = await env.app.request(
			"/apple/notifications",
			post({
				payload: env.issuer.token({
					iss: "https://appleid.apple.com",
					aud: APPLE_BUNDLE,
					iat: nowSeconds(),
					events: JSON.stringify({
						type: "consent-revoked",
						sub: "apple-sub",
						event_time: Date.now(),
					}),
				}),
			}),
		);
		expect(response.status).toBe(500);
		expect(errors).toEqual([
			expect.objectContaining({ message: "revoke failed" }),
		]);
		expect(env.warnings).toEqual(["Apple notification could not be released"]);
	});

	it("ignores replayed and stale notifications", async () => {
		const env = setup();
		const signIn = async (iat: number) =>
			(await (
				await env.app.request(
					"/oauth/apple/id-token",
					post({
						idToken: appleToken(env.issuer, { iat }),
						nonce: "raw-nonce",
					}),
				)
			).json()) as SignInResponse;
		await signIn(nowSeconds());
		const revoked = env.issuer.token({
			iss: "https://appleid.apple.com",
			aud: APPLE_BUNDLE,
			iat: nowSeconds(),
			events: JSON.stringify({
				type: "consent-revoked",
				sub: "apple-sub",
				event_time: Date.now(),
			}),
		});
		await env.app.request("/apple/notifications", post({ payload: revoked }));
		const count = () =>
			env.store.db.prepare("SELECT COUNT(*) AS n FROM ploy_identities").get();
		expect(count()).toEqual({ n: 0 });

		// The user signs in with Apple again; the old event must not undo it.
		await new Promise((resolve) => setTimeout(resolve, 5));
		const { session } = await signIn(nowSeconds() - 1);
		expect(count()).toEqual({ n: 1 });
		const replay = await env.app.request(
			"/apple/notifications",
			post({ payload: revoked }),
		);
		expect(replay.status).toBe(200);
		expect(count()).toEqual({ n: 1 });

		const stale = await env.app.request(
			"/apple/notifications",
			post({
				payload: env.issuer.token({
					iss: "https://appleid.apple.com",
					aud: APPLE_BUNDLE,
					iat: nowSeconds(),
					events: {
						type: "account-delete",
						sub: "apple-sub",
						event_time: Date.now() - 60 * 60 * 1000,
					},
				}),
			}),
		);
		expect(stale.status).toBe(200);
		expect(count()).toEqual({ n: 1 });
		expect((await me(env.app, session.accessToken)).status).toBe(200);
	});
});
