import { createHmac } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { redisAuthRateLimiter } from "@/auth-rate-limiter.js";

import { createMemoryRateLimiter } from "./rate-limit.js";
import { createAuthRoutes } from "./routes.js";
import { PLOY_AUTH_TABLES } from "./schema.js";
import {
	createAccessToken,
	createRefreshToken,
	createSessionToken,
	hashToken,
	SESSION_COOKIE,
	signFlow,
} from "./tokens.js";

import type { AuthHooksRuntime } from "./hooks.js";
import type { NativeSessionTokens } from "./token-sessions.js";
import type { AuthRuntime, AuthSettings } from "./types.js";

const { consumeRateLimit } = vi.hoisted(() => ({ consumeRateLimit: vi.fn() }));

vi.mock("@meetploy/cache", () => ({ consumeRateLimit }));

/** The binding forwards its caller's token and nothing about the caller. */
const binding = (token?: string): Record<string, string> => ({
	"Content-Type": "application/json",
	...(token ? { Authorization: `Bearer ${token}` } : {}),
});

/** What the handler's public auth proxy adds to every request it forwards. */
const BROWSER = { "X-Ploy-Auth-Transport": "browser" };

const SECRET = "test-secret";
const PER_SESSION = 6000;
const SIGN_OUTS_PER_SESSION = 600;
const PER_IP = 600;
const TOKENS_PER_IP = 120;

let scopeCounter = 0;

async function setup(
	settings: Partial<AuthSettings> = {},
	overrides: Partial<AuthRuntime> = {},
) {
	const db = new DatabaseSync(":memory:");
	const statements: string[] = [];
	const limiter = createMemoryRateLimiter();
	const keys: string[] = [];
	const runtime: AuthRuntime = {
		scope: `session-check-${++scopeCounter}`,
		store: {
			query: <T>(sql: string, params: unknown[] = []) => {
				statements.push(sql);
				return Promise.resolve(
					db.prepare(sql).all(...(params as SQLInputValue[])) as T[],
				);
			},
			execute: (sql, params = []) => {
				statements.push(sql);
				db.prepare(sql).run(...(params as SQLInputValue[]));
				return Promise.resolve();
			},
			exec: (sql) => {
				db.exec(sql);
				return Promise.resolve();
			},
		},
		tables: PLOY_AUTH_TABLES,
		secret: SECRET,
		settings: {
			passwordEnabled: true,
			passkeyEnabled: false,
			magicLinkEnabled: false,
			emailCodeEnabled: false,
			allowSignups: true,
			requireName: false,
			sessionExpiry: 3600,
			requireEmailVerification: false,
			providers: {},
			...settings,
		},
		authBaseUrl: null,
		appOrigin: null,
		isAllowedAppOrigin: () => false,
		clientIp: null,
		secureCookies: true,
		rateLimiter: {
			hit: (key, limit, windowSeconds) => {
				keys.push(key);
				return limiter.hit(key, limit, windowSeconds);
			},
		},
		rpName: "Test App",
		...overrides,
	};
	const app = createAuthRoutes({ resolveRuntime: () => runtime });
	await app.request("/config");
	statements.length = 0;

	let users = 0;
	const addUser = () => {
		const id = `user-${++users}`;
		const at = new Date().toISOString();
		db.prepare(
			`INSERT INTO ${PLOY_AUTH_TABLES.users} (id, email, email_verified, password_hash, created_at, updated_at) VALUES (?, ?, 1, '', ?, ?)`,
		).run(id, `${id}@example.com`, at, at);
		return id;
	};
	const addSession = (
		userId = addUser(),
		created = createSessionToken(userId, `${userId}@example.com`, SECRET, 3600),
	) => {
		db.prepare(
			`INSERT INTO ${PLOY_AUTH_TABLES.sessions} (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`,
		).run(
			created.sessionId,
			userId,
			hashToken(created.token),
			created.expiresAt.toISOString(),
			new Date().toISOString(),
		);
		return { ...created, userId };
	};
	const me = (headers: Record<string, string>) =>
		app.request("/me", { headers });
	const statuses = async (
		count: number,
		headers: (index: number) => Record<string, string>,
	) => {
		const counts: Record<number, number> = {};
		for (let index = 0; index < count; index++) {
			const { status } = await me(headers(index));
			counts[status] = (counts[status] ?? 0) + 1;
		}
		return counts;
	};
	const signOut = (headers: Record<string, string>) =>
		app.request("/signout", { method: "POST", headers, body: "{}" });
	const post = (
		path: string,
		body: object,
		headers: Record<string, string> = binding(),
	) =>
		app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
	const revoke = (
		token: string | undefined,
		headers?: Record<string, string>,
		body: object = {},
	) => post("/token/revoke", { token, ...body }, headers);
	const addNativeSession = async (userId = addUser()) => {
		const { session } = (await (
			await post("/sessions", { userId })
		).json()) as { session: NativeSessionTokens };
		return session;
	};
	const refresh = (refreshToken: string) =>
		post("/token", {
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			clientIp: "203.0.113.99",
		});
	const sessionRows = () =>
		db
			.prepare(`SELECT id, user_id, revoked FROM ${PLOY_AUTH_TABLES.sessions}`)
			.all() as { id: string; user_id: string; revoked: number }[];
	return {
		app,
		db,
		runtime,
		keys,
		statements,
		addNativeSession,
		addSession,
		me,
		refresh,
		revoke,
		sessionRows,
		signOut,
		statuses,
	};
}

const encode = (value: unknown) =>
	Buffer.from(JSON.stringify(value)).toString("base64url");

function jwt(
	payload: Record<string, unknown>,
	{ secret = SECRET, alg = "HS256" as string | undefined } = {},
): string {
	const data = `${encode({ alg, typ: "JWT" })}.${encode(payload)}`;
	return `${data}.${createHmac("sha256", secret).update(data).digest("base64url")}`;
}

const seconds = () => Math.floor(Date.now() / 1000);
const claims = (overrides: Record<string, unknown> = {}) => ({
	sub: "user-1",
	email: "user-1@example.com",
	iat: seconds(),
	exp: seconds() + 3600,
	jti: "session",
	...overrides,
});

const refusedTokens: [string, () => string | undefined][] = [
	["no token", () => undefined],
	["an arbitrary string", () => "made-up"],
	["three arbitrary parts", () => "a.b.c"],
	["no signature", () => `${jwt(claims()).split(".", 2).join(".")}.`],
	[
		"the none algorithm without a signature",
		() => `${encode({ alg: "none" })}.${encode(claims())}.`,
	],
	["a signed none algorithm", () => jwt(claims(), { alg: "none" })],
	["another algorithm", () => jwt(claims(), { alg: "HS512" })],
	["another project's key", () => jwt(claims(), { secret: "other-project" })],
	["a replaced key", () => jwt(claims(), { secret: "previous-secret" })],
	[
		"a changed payload",
		() => {
			const [header, , signature] = jwt(claims()).split(".");
			return `${header}.${encode(claims({ sub: "user-2" }))}.${signature}`;
		},
	],
	["a past expiry", () => jwt(claims({ exp: seconds() - 1 }))],
	["no expiry", () => jwt(claims({ exp: undefined }))],
	["no session id", () => jwt(claims({ jti: undefined }))],
	["no user", () => jwt(claims({ sub: undefined }))],
	["a refresh token", () => createRefreshToken()],
	["a sign-in flow token", () => signFlow({ kind: "oauth" }, SECRET)],
];

// One fixed window, so a slow machine cannot start a second one.
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
});

afterEach(() => {
	vi.useRealTimers();
	consumeRateLimit.mockReset();
});

describe("session checks through the auth binding", () => {
	it("admits many sessions of one project in one window", async () => {
		const { addSession, statuses } = await setup();
		const sessions = Array.from({ length: PER_IP + 100 }, () => addSession());
		expect(
			await statuses(sessions.length * 2, (index) =>
				binding(sessions[index % sessions.length].token),
			),
		).toEqual({ 200: sessions.length * 2 });
	});

	it("limits one session without affecting the others", async () => {
		const { addSession, me, statuses } = await setup();
		const busy = addSession();
		const sameUser = addSession(busy.userId);
		const other = addSession();

		expect(await statuses(PER_SESSION, () => binding(busy.token))).toEqual({
			200: PER_SESSION,
		});
		const limited = await me(binding(busy.token));
		expect(limited.status).toBe(429);
		expect(limited.headers.get("Retry-After")).toBe("60");
		expect(await limited.json()).toMatchObject({ code: "rate_limited" });
		expect((await me(binding(sameUser.token))).status).toBe(200);
		expect((await me(binding(other.token))).status).toBe(200);

		vi.setSystemTime(Date.now() + 60_000);
		expect((await me(binding(busy.token))).status).toBe(200);
	});

	it("counts every access token of a session together", async () => {
		const { app, addSession, me, keys } = await setup();
		const { userId } = addSession();
		const post = async (path: string, body: object) =>
			(await (
				await app.request(path, {
					method: "POST",
					headers: binding(),
					body: JSON.stringify(body),
				})
			).json()) as {
				session: { accessToken: string; refreshToken: string };
			};
		const first = (await post("/sessions", { userId })).session;
		expect((await me(binding(first.accessToken))).status).toBe(200);
		const firstKey = keys.at(-1);
		const second = (
			await post("/token", {
				grant_type: "refresh_token",
				refresh_token: first.refreshToken,
			})
		).session;
		expect(second.accessToken).not.toBe(first.accessToken);
		expect((await me(binding(second.accessToken))).status).toBe(200);
		expect(keys.at(-1)).toBe(firstKey);
	});

	it("keys the limit on the session id, never on the token", async () => {
		const { addSession, me, keys, runtime } = await setup();
		const { token, sessionId } = addSession();
		await me(binding(token));
		expect(keys).toEqual([
			`ploy-auth:${runtime.scope}:checkPerSession:${sessionId}`,
		]);
	});

	it.each(refusedTokens)(
		"refuses %s without the database or a counter",
		async (_name, token) => {
			const { me, keys, statements } = await setup();
			const response = await me(binding(token()));
			expect(response.status).toBe(401);
			expect(await response.json()).toMatchObject({ code: "unauthorized" });
			expect(statements).toEqual([]);
			expect(keys).toEqual([]);
		},
	);

	it("keeps admitting valid sessions while other tokens are refused", async () => {
		const { addSession, me, statuses } = await setup();
		const { token } = addSession();
		const refused = refusedTokens.map(([, create]) => create());
		expect(
			await statuses(PER_IP * 2, (index) =>
				binding(refused[index % refused.length]),
			),
		).toEqual({ 401: PER_IP * 2 });
		expect((await me(binding(token))).status).toBe(200);
	});

	it.each<[string, (userId: string) => string]>([
		["a token in its last second", () => jwt(claims({ exp: seconds() + 1 }))],
		["a token from a clock ahead", () => jwt(claims({ iat: seconds() + 300 }))],
		[
			"an older token without the later claims",
			() => jwt({ sub: "user-1", jti: "session", exp: seconds() + 60 }),
		],
		[
			"a native access token",
			(userId) =>
				createAccessToken(userId, "user-1@example.com", SECRET, "session", 900)
					.token,
		],
		[
			"a token shared across the cookie domain",
			() => jwt(claims({ cookieDomain: "example.com" })),
		],
	])("still accepts %s", async (_name, create) => {
		const { addSession, me } = await setup(
			{},
			{ validatedCookieDomain: "example.com" },
		);
		const token = create("user-1");
		addSession(undefined, {
			token,
			sessionId: "session",
			expiresAt: new Date(Date.now() + 3600_000),
		});
		expect((await me(binding(token))).status).toBe(200);
	});

	it.each<
		[string, string, (session: { token: string; userId: string }) => object]
	>([
		["signed out", "/signout", () => ({})],
		["revoked", "/token/revoke", ({ token }) => ({ token })],
		["deleted with its user", "/users/delete", ({ userId }) => ({ userId })],
	])(
		"refuses a session on the next call once %s",
		async (_name, path, body) => {
			const { app, addSession, me } = await setup({
				sessionCookieCacheMaxAge: 300,
			});
			const session = addSession();
			expect((await me(binding(session.token))).status).toBe(200);
			const ended = await app.request(path, {
				method: "POST",
				headers: binding(session.token),
				body: JSON.stringify(body(session)),
			});
			expect(ended.status).toBe(200);
			expect((await me(binding(session.token))).status).toBe(401);
		},
	);

	it("reads the session's state from the database on every call", async () => {
		const { addSession, me, statements } = await setup({
			sessionCookieCacheMaxAge: 300,
		});
		const { token } = addSession();
		for (let call = 0; call < 3; call++) {
			statements.length = 0;
			expect((await me(binding(token))).status).toBe(200);
			expect(
				statements.some((sql) => sql.includes(PLOY_AUTH_TABLES.sessions)),
			).toBe(true);
		}
	});

	it("admits session checks while the limit store is unavailable", async () => {
		consumeRateLimit.mockImplementation(
			(_key, _limit, windowSeconds: number, _amount, failOpen: boolean) =>
				Promise.resolve({
					allowed: failOpen,
					retryAfter: failOpen ? 0 : windowSeconds,
					unavailable: true,
				}),
		);
		const { addSession, me } = await setup(
			{},
			{ rateLimiter: redisAuthRateLimiter },
		);
		const { token } = addSession();
		expect((await me(binding(token))).status).toBe(200);
		expect((await me({ ...binding(token), ...BROWSER })).status).toBe(200);
		expect((await me(binding("made-up"))).status).toBe(401);
		expect(consumeRateLimit).toHaveBeenCalledTimes(2);
	});
});

describe("session checks outside the auth binding", () => {
	it.each([
		["Authorization", (token: string) => binding(token)],
		["Cookie", (token: string) => ({ Cookie: `${SESSION_COOKIE}=${token}` })],
	])("keeps the limit per address with %s", async (_name, credentials) => {
		const { addSession, me, runtime, statuses } = await setup(
			{},
			{ clientIp: "203.0.113.4" },
		);
		const sessions = [addSession(), addSession()];
		const headers = (index: number) => ({
			...credentials(sessions[index % 2].token),
			...BROWSER,
		});
		expect(await statuses(PER_IP, headers)).toEqual({ 200: PER_IP });
		const limited = await me(headers(0));
		expect(limited.status).toBe(429);
		expect(limited.headers.get("Retry-After")).toBe("60");

		runtime.clientIp = "203.0.113.5";
		expect((await me(headers(0))).status).toBe(200);
	});

	it("counts refused tokens against their address", async () => {
		const { me, statuses } = await setup({}, { clientIp: "203.0.113.4" });
		const headers = { ...binding("made-up"), ...BROWSER };
		expect(await statuses(PER_IP, () => headers)).toEqual({ 401: PER_IP });
		expect((await me(headers)).status).toBe(429);
	});

	it.each([
		["the public proxy's marker", BROWSER],
		["a forwarded host", { "X-Forwarded-Host": "app.example.com" }],
		["fetch metadata", { "Sec-Fetch-Site": "same-origin" }],
		["a fetch mode", { "Sec-Fetch-Mode": "cors" }],
		["an origin", { Origin: "https://app.example.com" }],
	])(
		"shares one limit without an address for calls with %s",
		async (_name, marker) => {
			const { addSession, me, statuses } = await setup();
			const sessions = [addSession(), addSession()];
			const headers = (index: number) => ({
				...binding(sessions[index % 2].token),
				...marker,
			});
			expect(await statuses(PER_IP, headers)).toEqual({ 200: PER_IP });
			expect((await me(headers(0))).status).toBe(429);
			expect((await me(headers(1))).status).toBe(429);
		},
	);
});

describe("sign-out through the auth binding", () => {
	it("signs a session out while other tokens do not verify", async () => {
		const { addSession, me, signOut } = await setup();
		const { token } = addSession();
		const refused = refusedTokens.map(([, create]) => create());
		for (let index = 0; index < PER_IP * 2; index++) {
			const response = await signOut(binding(refused[index % refused.length]));
			expect(response.status).toBe(200);
		}
		expect((await me(binding(token))).status).toBe(200);
		expect((await signOut(binding(token))).status).toBe(200);
		expect((await me(binding(token))).status).toBe(401);
	});

	it("ends every session of a project at once when all sign out", async () => {
		const { addSession, me, signOut } = await setup();
		const sessions = Array.from({ length: PER_IP + 100 }, () => addSession());
		for (const { token } of sessions) {
			const response = await signOut(binding(token));
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ success: true });
			expect((await me(binding(token))).status).toBe(401);
		}
	});

	it("limits one session without affecting the others", async () => {
		const { addSession, me, signOut } = await setup();
		const busy = addSession();
		const sameUser = addSession(busy.userId);
		const other = addSession();
		for (let call = 0; call < SIGN_OUTS_PER_SESSION; call++) {
			expect((await signOut(binding(busy.token))).status).toBe(200);
		}
		const limited = await signOut(binding(busy.token));
		expect(limited.status).toBe(429);
		expect(limited.headers.get("Retry-After")).toBe("60");
		for (const { token } of [sameUser, other]) {
			expect((await signOut(binding(token))).status).toBe(200);
			expect((await me(binding(token))).status).toBe(401);
		}
	});

	it("answers a second sign-out like the first and counts both per session", async () => {
		const { addSession, keys, runtime, signOut } = await setup();
		const { token, sessionId } = addSession();
		for (let call = 0; call < 2; call++) {
			const response = await signOut(binding(token));
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ success: true });
		}
		const key = `ploy-auth:${runtime.scope}:signOutPerSession:${sessionId}`;
		expect(keys).toEqual([key, key]);
	});

	it.each(refusedTokens)(
		"confirms a sign-out with %s without the database or a counter",
		async (_name, token) => {
			const { keys, signOut, statements } = await setup();
			const response = await signOut(binding(token()));
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ success: true });
			expect(statements).toEqual([]);
			expect(keys).toEqual([]);
		},
	);

	it("signs out a session that is over its limit of checks", async () => {
		const { addSession, me, signOut, statuses } = await setup();
		const { token } = addSession();
		await statuses(PER_SESSION, () => binding(token));
		expect((await me(binding(token))).status).toBe(429);
		expect((await signOut(binding(token))).status).toBe(200);
		vi.setSystemTime(Date.now() + 60_000);
		expect((await me(binding(token))).status).toBe(401);
	});

	it("signs out while the limit store is unavailable", async () => {
		consumeRateLimit.mockImplementation(
			(_key, _limit, windowSeconds: number, _amount, failOpen: boolean) =>
				Promise.resolve({
					allowed: failOpen,
					retryAfter: failOpen ? 0 : windowSeconds,
					unavailable: true,
				}),
		);
		const { addSession, me, signOut } = await setup(
			{},
			{ rateLimiter: redisAuthRateLimiter },
		);
		const { token } = addSession();
		expect((await signOut(binding(token))).status).toBe(200);
		expect((await me(binding(token))).status).toBe(401);
	});
});

describe("sign-out outside the auth binding", () => {
	it.each([
		["an address", "203.0.113.4"],
		["no address", null],
	])("keeps the limit per address with %s", async (_name, clientIp) => {
		const { addSession, me, runtime, signOut } = await setup({}, { clientIp });
		const { token } = addSession();
		const refused = { ...binding("made-up"), ...BROWSER };
		for (let call = 0; call < PER_IP; call++) {
			expect((await signOut(refused)).status).toBe(200);
		}
		const cookie = { Cookie: `${SESSION_COOKIE}=${token}`, ...BROWSER };
		expect((await signOut(cookie)).status).toBe(429);

		runtime.clientIp = "203.0.113.5";
		expect((await signOut(cookie)).status).toBe(200);
		expect((await me({ ...binding(token), ...BROWSER })).status).toBe(401);
	});
});

describe("revoking through the auth binding", () => {
	const unmatchedTokens = refusedTokens.flatMap(([name, create]) => {
		const token = create();
		return token ? [[name, token] as const] : [];
	});

	it("revokes a session while other tokens match no session", async () => {
		const { addNativeSession, me, refresh, revoke } = await setup();
		const session = await addNativeSession();
		for (let index = 0; index < TOKENS_PER_IP * 2; index++) {
			const [, token] = unmatchedTokens[index % unmatchedTokens.length];
			expect((await revoke(token)).status).toBe(200);
		}
		expect((await me(binding(session.accessToken))).status).toBe(200);
		expect((await revoke(session.refreshToken)).status).toBe(200);
		expect((await me(binding(session.accessToken))).status).toBe(401);
		expect((await refresh(session.refreshToken)).status).toBe(401);
	});

	it("ends every session of a project when all are revoked at once", async () => {
		const { addSession, me, revoke } = await setup();
		const sessions = Array.from({ length: TOKENS_PER_IP + 30 }, () =>
			addSession(),
		);
		for (const { token } of sessions) {
			expect((await revoke(token)).status).toBe(200);
			expect((await me(binding(token))).status).toBe(401);
		}
	});

	it("limits one session without affecting the others", async () => {
		const { addSession, me, revoke } = await setup();
		const busy = addSession();
		const sameUser = addSession(busy.userId);
		const other = addSession();
		for (let call = 0; call < SIGN_OUTS_PER_SESSION; call++) {
			expect((await revoke(busy.token)).status).toBe(200);
		}
		const limited = await revoke(busy.token);
		expect(limited.status).toBe(429);
		expect(limited.headers.get("Retry-After")).toBe("60");
		expect(await limited.json()).toMatchObject({ code: "rate_limited" });
		for (const { token } of [sameUser, other]) {
			expect((await revoke(token)).status).toBe(200);
			expect((await me(binding(token))).status).toBe(401);
		}
	});

	it("counts every token of a session together with its sign-outs", async () => {
		const { addNativeSession, keys, refresh, revoke, runtime, ...rest } =
			await setup();
		const first = await addNativeSession();
		const second = (
			(await (await refresh(first.refreshToken)).json()) as {
				session: NativeSessionTokens;
			}
		).session;
		const [{ id }] = rest.sessionRows();
		keys.length = 0;
		await rest.signOut(binding(second.accessToken));
		for (const token of [
			first.accessToken,
			first.refreshToken,
			second.accessToken,
			second.refreshToken,
		]) {
			expect((await revoke(token)).status).toBe(200);
		}
		expect(keys).toEqual(
			Array(5).fill(`ploy-auth:${runtime.scope}:signOutPerSession:${id}`),
		);
	});

	it.each([
		...unmatchedTokens,
		["a verified access token", jwt(claims({ exp: 4102444800 }))] as const,
	])(
		"counts nothing for a token that matches no session: %s",
		async (_name, token) => {
			const { keys, revoke, statements } = await setup();
			const response = await revoke(token);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ success: true });
			expect(keys).toEqual([]);
			expect(statements.length).toBeLessThanOrEqual(1);
		},
	);

	it("finds the session of a refresh token with one indexed query", async () => {
		const { addNativeSession, db, revoke, statements } = await setup();
		const { refreshToken } = await addNativeSession();
		for (const token of [createRefreshToken(), refreshToken]) {
			statements.length = 0;
			await revoke(token);
			const reads = statements.filter((sql) => sql.startsWith("SELECT"));
			expect(reads).toHaveLength(1);
			const plan = db.prepare(`EXPLAIN QUERY PLAN ${reads[0]}`).all("hash");
			expect(plan.map(({ detail }) => detail)).toEqual([
				expect.stringMatching(/^SEARCH r USING INDEX .*\(token_hash=\?\)$/),
				expect.stringMatching(/^SEARCH s USING INDEX .*\(id=\?\)$/),
			]);
		}
	});

	it("asks for a token without the database or a counter", async () => {
		const { keys, revoke, statements } = await setup();
		const response = await revoke(undefined);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ code: "invalid_request" });
		expect(statements).toEqual([]);
		expect(keys).toEqual([]);
	});

	it.each<
		[
			string,
			(first: NativeSessionTokens, second: NativeSessionTokens) => string,
		]
	>([
		["its access token", (_first, second) => second.accessToken],
		["its refresh token", (_first, second) => second.refreshToken],
		["a replaced access token", (first) => first.accessToken],
		["a replaced refresh token", (first) => first.refreshToken],
	])("ends a session by %s, and once only", async (_name, pick) => {
		const after = vi.fn<AuthHooksRuntime["after"]>(() => Promise.resolve());
		const { addNativeSession, me, refresh, revoke, sessionRows } = await setup(
			{},
			{
				hooks: {
					before: () => Promise.resolve({ allow: true, message: null }),
					after,
				},
			},
		);
		const first = await addNativeSession();
		const { session: second } = (await (
			await refresh(first.refreshToken)
		).json()) as { session: NativeSessionTokens };
		expect((await me(binding(second.accessToken))).status).toBe(200);
		after.mockClear();
		for (let call = 0; call < 2; call++) {
			const response = await revoke(pick(first, second));
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ success: true });
			expect(sessionRows()).toMatchObject([{ revoked: 1 }]);
		}
		expect((await me(binding(second.accessToken))).status).toBe(401);
		expect((await refresh(second.refreshToken)).status).toBe(401);
		expect(after.mock.calls).toEqual([
			["afterSignOut", expect.objectContaining({ userId: "user-1" })],
		]);
	});

	it("ends a session by an expired access token", async () => {
		const { addNativeSession, refresh, revoke, sessionRows } = await setup({
			accessTokenTtl: 300,
		});
		const session = await addNativeSession();
		vi.setSystemTime(Date.now() + 301_000);
		const response = await revoke(session.accessToken);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ success: true });
		expect(sessionRows()).toMatchObject([{ revoked: 1 }]);
		expect((await refresh(session.refreshToken)).status).toBe(401);
	});

	it("confirms a session that was already signed out", async () => {
		const { addSession, revoke, sessionRows, signOut } = await setup();
		const { token } = addSession();
		await signOut(binding(token));
		const response = await revoke(token);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ success: true });
		expect(sessionRows()).toMatchObject([{ revoked: 1 }]);
	});

	it("revokes while the limit store is unavailable", async () => {
		consumeRateLimit.mockImplementation(
			(_key, _limit, windowSeconds: number, _amount, failOpen: boolean) =>
				Promise.resolve({
					allowed: failOpen,
					retryAfter: failOpen ? 0 : windowSeconds,
					unavailable: true,
				}),
		);
		const { addSession, me, revoke } = await setup(
			{},
			{ rateLimiter: redisAuthRateLimiter },
		);
		const { token } = addSession();
		expect((await revoke(token)).status).toBe(200);
		expect((await me(binding(token))).status).toBe(401);
	});
});

describe("revoking with an address or outside the auth binding", () => {
	it.each<[string, string | null, Record<string, string>, object]>([
		["a call that names an address", null, {}, { clientIp: "203.0.113.4" }],
		["a call that carries an address", "203.0.113.4", {}, {}],
		["a public call with an address", "203.0.113.4", BROWSER, {}],
		["a public call without an address", null, BROWSER, {}],
	])(
		"keeps the limit per address for %s",
		async (_name, clientIp, marker, body) => {
			const { addSession, keys, me, revoke, runtime } = await setup(
				{},
				{ clientIp },
			);
			const { token } = addSession();
			const headers = { ...binding(), ...marker };
			for (let call = 0; call < TOKENS_PER_IP; call++) {
				expect((await revoke("made-up", headers, body)).status).toBe(200);
			}
			expect((await revoke(token, headers, body)).status).toBe(429);
			expect(new Set(keys).size).toBe(1);
			expect(keys[0]).toContain(":tokenPerIp:");
			expect((await me(binding(token))).status).toBe(200);

			runtime.clientIp = "203.0.113.5";
			expect((await revoke(token, headers)).status).toBe(200);
			expect((await me(binding(token))).status).toBe(401);
		},
	);
});
