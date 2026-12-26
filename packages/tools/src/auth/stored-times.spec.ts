import { generateKeyPairSync } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import * as webauthn from "@simplewebauthn/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { AuthHttpError } from "./errors.js";
import { clearJwksCache, sha256Hex } from "./id-token.js";
import { createTestIssuer, nowSeconds } from "./id-token.test-support.js";
import { memoryAuthMarks } from "./memory-marks.test-support.js";
import { createMemoryRateLimiter } from "./rate-limit.js";
import { createAuthRoutes } from "./routes.js";
import { PLOY_AUTH_TABLES } from "./schema.js";
import { FLOW_COOKIE, SESSION_COOKIE, SESSION_FRESH_COOKIE } from "./tokens.js";

import type { NativeSessionTokens } from "./token-sessions.js";
import type { AuthEmailMessage, AuthRuntime, AuthSettings } from "./types.js";

vi.mock("@simplewebauthn/server", async (importOriginal) => ({
	...(await importOriginal<typeof webauthn>()),
	verifyRegistrationResponse: vi.fn(),
	verifyAuthenticationResponse: vi.fn(),
}));

const ORIGIN = "https://app.example.com";
const APPLE_KEY = generateKeyPairSync("ec", { namedCurve: "P-256" })
	.privateKey.export({ format: "pem", type: "pkcs8" })
	.toString();
const START = Date.parse("2026-01-01T10:20:30.400Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let scopes = 0;

function setup(
	settings: Partial<AuthSettings> = {},
	{ anonymous = true, providerTokenSeconds = 3600 } = {},
) {
	clearJwksCache();
	const db = new DatabaseSync(":memory:");
	const issuer = createTestIssuer();
	const inbox: AuthEmailMessage[] = [];
	const marks = memoryAuthMarks();
	let refreshes = 0;
	const runtime: AuthRuntime = {
		scope: `stored-times-${++scopes}`,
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
		secret: "test-secret",
		settings: {
			passwordEnabled: true,
			passkeyEnabled: true,
			magicLinkEnabled: true,
			emailCodeEnabled: false,
			allowSignups: true,
			requireName: false,
			sessionExpiry: 7 * 24 * 3600,
			sessionUpdateAge: 24 * 3600,
			requireEmailVerification: false,
			providers: {
				apple: {
					clientId: "ai.example.web",
					clientSecret: APPLE_KEY,
					teamId: "TEAM123456",
					keyId: "KEY1234567",
					audiences: ["ai.example.app"],
				},
			},
			...settings,
		},
		authBaseUrl: `${ORIGIN}/_ploy/auth`,
		appOrigin: ORIGIN,
		isAllowedAppOrigin: (origin) => origin === ORIGIN,
		clientIp: null,
		anonymous,
		marks,
		secureCookies: true,
		rateLimiter: {
			hit: () => Promise.resolve({ allowed: true, retryAfter: 0 }),
		},
		codeRateLimiter: createMemoryRateLimiter(),
		rpName: "Test App",
		email: {
			send: (message) => {
				inbox.push(message);
				return Promise.resolve();
			},
		},
		fetch: async (input, init) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.endsWith("/auth/keys")) {
				return await issuer.fetch(input, init);
			}
			const body = new URLSearchParams(String(init?.body ?? ""));
			const refreshing = body.get("grant_type") === "refresh_token";
			refreshes += refreshing ? 1 : 0;
			return Response.json({
				access_token: refreshing ? `refreshed-${refreshes}` : "apple-access",
				refresh_token: "apple-refresh",
				expires_in: refreshing ? 3600 : providerTokenSeconds,
				id_token: issuer.token({
					iss: "https://appleid.apple.com",
					aud: body.get("client_id"),
					sub: "apple-sub",
				}),
			});
		},
	};
	const app = createAuthRoutes({ resolveRuntime: () => runtime });
	const post = async (path: string, body: object, cookies = "") =>
		await app.request(path, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(cookies ? { Cookie: cookies, Origin: ORIGIN } : {}),
			},
			body: JSON.stringify(body),
		});
	const appleToken = (claims: object = {}) =>
		issuer.token({
			iss: "https://appleid.apple.com",
			aud: "ai.example.app",
			sub: "apple-sub",
			email: "ada@example.com",
			email_verified: true,
			iat: nowSeconds(),
			exp: nowSeconds() + 600,
			nonce: sha256Hex("nonce"),
			...claims,
		});
	return {
		db,
		inbox,
		marks,
		runtime,
		refreshes: () => refreshes,
		appleToken,
		issuer,
		post,
		get: async (path: string, token: string) =>
			await app.request(path, {
				headers: { Authorization: `Bearer ${token}` },
			}),
		/** As a browser asks, so a renewed session comes with its cookie. */
		me: async (session: string, cookies = "") =>
			await app.request("/me", {
				headers: {
					Cookie: `${SESSION_COOKIE}=${session}${cookies}`,
					Origin: ORIGIN,
				},
			}),
		signInWithApple: async (body: object = {}, claims: object = {}) => {
			const response = await post("/oauth/apple/id-token", {
				idToken: appleToken(claims),
				nonce: "nonce",
				...body,
			});
			expect(response.status).toBe(200);
			return ((await response.json()) as { session: NativeSessionTokens })
				.session;
		},
		refresh: async (refreshToken: string) =>
			await post("/token", {
				grant_type: "refresh_token",
				refresh_token: refreshToken,
			}),
		email: async (): Promise<AuthEmailMessage> =>
			await vi.waitFor(() => {
				expect(inbox).not.toEqual([]);
				return inbox.pop()!;
			}),
	};
}

const unavailable = () => new AuthHttpError(503, "Unavailable", "unavailable");

type Env = ReturnType<typeof setup>;

function cookie(response: Response, name = SESSION_COOKIE) {
	const header = response.headers
		.getSetCookie()
		.reverse()
		.find((value) => value.startsWith(`${name}=`));
	const [pair] = header?.split(";") ?? [""];
	return {
		pair,
		value: pair.slice(name.length + 1),
		maxAge: Number(/Max-Age=(\d+)/.exec(header ?? "")?.[1]),
	};
}

async function pair(response: Response): Promise<NativeSessionTokens> {
	expect(response.status).toBe(200);
	return ((await response.json()) as { session: NativeSessionTokens }).session;
}

const linkToken = (message: AuthEmailMessage) =>
	new URL(/https:\S+/.exec(message.text)![0]).searchParams.get("token")!;
const codeOf = (message: AuthEmailMessage) =>
	/\b\d{6}\b/.exec(message.text)![0];

/** Every value of every table that tells more about a time than its hour. */
function exactTimes({ db }: Env): string[] {
	const tables = db
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
		.all() as { name: string }[];
	expect(tables.length).toBeGreaterThanOrEqual(6);
	return tables.flatMap(({ name }) =>
		db
			.prepare(`SELECT * FROM ${name}`)
			.all()
			.flatMap((row) =>
				Object.entries(row)
					.filter(
						([, value]) =>
							(typeof value === "number" && value > 1e9) ||
							(
								String(value).match(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d/g) ?? []
							).some((time) => !time.endsWith(":00:00")) ||
							/\d{4}-\d\d-\d\dT\d\d:00:00\.(?!000)/.test(String(value)),
					)
					.map(([column]) => `${name}.${column}`),
			),
	);
}

function passTime(ms: number): void {
	vi.setSystemTime(Date.now() + ms);
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
	vi.setSystemTime(START);
});

afterEach(() => {
	vi.useRealTimers();
});

async function useEverything(env: Env): Promise<string[]> {
	const found = new Set<string>();
	const look = () => {
		exactTimes(env).forEach((column) => found.add(column));
	};
	const signUp = await env.post("/signup", {
		email: "grace@example.com",
		password: "correct horse",
	});
	expect(signUp.status).toBe(200);
	look();

	passTime(25 * HOUR);
	const me = await env.get("/me", cookie(signUp).value);
	expect(me.status).toBe(200);
	const changed = await env.post(
		"/password/change",
		{ currentPassword: "correct horse", newPassword: "battery staple" },
		cookie(signUp).pair,
	);
	expect(changed.status).toBe(200);
	look();

	passTime(3 * MINUTE);
	await env.post("/magic-link", { email: "grace@example.com" });
	const link = linkToken(await env.email());
	look();
	const linked = await env.post("/magic-link/verify", { token: link });
	expect(linked.status).toBe(200);
	look();

	env.runtime.settings.emailCodeEnabled = true;
	await env.post("/email-code", { email: "grace@example.com" });
	const code = codeOf(await env.email());
	look();
	const coded = await env.post("/email-code/verify", {
		email: "grace@example.com",
		code,
	});
	expect(coded.status).toBe(200);
	look();

	const native = await env.signInWithApple({ authorizationCode: "code" });
	look();
	passTime(2 * MINUTE);
	const renewed = await pair(await env.refresh(native.refreshToken));
	look();
	passTime(HOUR);
	const provider = await env.get(
		"/provider-token/apple",
		(await pair(await env.refresh(renewed.refreshToken))).accessToken,
	);
	expect(provider.status).toBe(200);
	expect(env.refreshes()).toBe(1);
	look();
	await env.signInWithApple();
	look();
	const event = await env.post("/apple/notifications", {
		payload: env.issuer.token({
			iss: "https://appleid.apple.com",
			aud: "ai.example.app",
			iat: nowSeconds(),
			events: JSON.stringify({
				type: "email-disabled",
				sub: "apple-sub",
				event_time: Date.now(),
			}),
		}),
	});
	expect(event.status).toBe(200);
	look();

	const options = await env.post(
		"/passkey/register/options",
		{},
		cookie(coded).pair,
	);
	vi.mocked(webauthn.verifyRegistrationResponse).mockResolvedValue({
		verified: true,
		registrationInfo: {
			credential: {
				id: "passkey",
				publicKey: new Uint8Array([1]),
				counter: 0,
			},
			credentialDeviceType: "singleDevice",
			credentialBackedUp: false,
		},
	} as webauthn.VerifiedRegistrationResponse);
	const registered = await env.post(
		"/passkey/register/verify",
		{ response: {} },
		`${cookie(coded).pair}; ${cookie(options, FLOW_COOKIE).pair}`,
	);
	expect(registered.status).toBe(200);
	look();
	const login = await env.post("/passkey/login/options", {}, "a=b");
	vi.mocked(webauthn.verifyAuthenticationResponse).mockResolvedValue({
		verified: true,
		authenticationInfo: { newCounter: 1 },
	} as webauthn.VerifiedAuthenticationResponse);
	const passkey = await env.post(
		"/passkey/login/verify",
		{ response: { id: "passkey" } },
		cookie(login, FLOW_COOKIE).pair,
	);
	expect(passkey.status).toBe(200);
	look();
	const out = await env.post("/signout", {}, cookie(passkey).pair);
	expect(out.status).toBe(200);
	look();
	return [...found].sort();
}

test("no table tells more than the hour, whatever a user does", async () => {
	expect(await useEverything(setup())).toEqual([]);
});

test("the same shows exact times with request logs on", async () => {
	expect(await useEverything(setup({}, { anonymous: false }))).toEqual([
		"ploy_identities.created_at",
		"ploy_identities.token_expires_at",
		"ploy_identities.updated_at",
		"ploy_passkeys.created_at",
		"ploy_passkeys.last_used_at",
		"ploy_refresh_tokens.created_at",
		"ploy_refresh_tokens.expires_at",
		"ploy_refresh_tokens.used_at",
		"ploy_sessions.created_at",
		"ploy_sessions.expires_at",
		"ploy_tokens.created_at",
		"ploy_tokens.expires_at",
		"ploy_tokens.used_at",
		"ploy_users.created_at",
		"ploy_users.updated_at",
	]);
});

test("two times of a row together do not tell the minute either", async () => {
	const timesAt = async (minute: number) => {
		const env = setup(
			{
				sessionExpiry: 9000,
				sessionUpdateAge: 60,
				sessionMaxLifetime: 18_000,
			},
			{ providerTokenSeconds: 3000 },
		);
		const at = (hour: number) => {
			vi.setSystemTime(Date.UTC(2026, 0, 1, hour, minute));
		};
		at(10);
		const { value } = cookie(
			await env.post("/signup", {
				email: "grace@example.com",
				password: "correct horse",
			}),
		);
		const native = await env.signInWithApple({ authorizationCode: "code" });
		await env.post("/magic-link", { email: "grace@example.com" });
		env.runtime.settings.emailCodeEnabled = true;
		await env.post("/email-code", { email: "grace@example.com" });
		at(11);
		const { refreshToken } = await pair(await env.refresh(native.refreshToken));
		at(12);
		expect((await env.me(value)).status).toBe(200);
		await pair(await env.refresh(refreshToken));
		return Object.values(PLOY_AUTH_TABLES).flatMap((table) =>
			env.db
				.prepare(`SELECT * FROM ${table} ORDER BY rowid`)
				.all()
				.map((row) => [
					table,
					...Object.entries(row).filter(([column]) => column.endsWith("_at")),
				]),
		);
	};
	const early = await timesAt(1);
	expect(early.length).toBeGreaterThanOrEqual(10);
	for (const minute of [16, 29, 31, 46, 59]) {
		expect(await timesAt(minute)).toEqual(early);
	}
});

describe("links and codes end when they say, not with the hour", () => {
	test.each([
		["is still off", true],
		["was turned on in between", false],
	])("a link, while the setting %s", async (_name, anonymous) => {
		const env = setup();
		const send = async () => {
			await env.post("/magic-link", { email: "ada@example.com" });
			return linkToken(await env.email());
		};
		const [late, inTime] = [await send(), await send()];
		env.runtime.anonymous = anonymous;
		passTime(14 * MINUTE);
		const used = await env.post("/magic-link/verify", { token: inTime });
		expect(used.status).toBe(200);
		passTime(MINUTE);
		const refused = await env.post("/magic-link/verify", { token: late });
		expect(refused.status).toBe(400);
	});

	test.each([
		["is still off", true],
		["was turned on in between", false],
	])("a code, while the setting %s", async (_name, anonymous) => {
		const env = setup({ emailCodeEnabled: true, magicLinkEnabled: false });
		const verify = async (passes: number) => {
			env.runtime.anonymous = true;
			await env.post("/email-code", { email: "ada@example.com" });
			const code = codeOf(await env.email());
			env.runtime.anonymous = anonymous;
			passTime(passes);
			return (
				await env.post("/email-code/verify", { email: "ada@example.com", code })
			).status;
		};
		expect(await verify(10 * MINUTE - 1000)).toBe(200);
		expect(await verify(10 * MINUTE)).toBe(400);
	});

	test("a code is not used up while its mark cannot be read", async () => {
		const env = setup({ emailCodeEnabled: true, magicLinkEnabled: false });
		await env.post("/email-code", { email: "ada@example.com" });
		const code = codeOf(await env.email());
		const { get } = env.marks;
		env.marks.get = () => Promise.reject(unavailable());
		const body = { email: "ada@example.com", code };
		for (let attempt = 0; attempt < 6; attempt++) {
			expect((await env.post("/email-code/verify", body)).status).toBe(503);
		}
		env.marks.get = get;
		expect((await env.post("/email-code/verify", body)).status).toBe(200);
	});
});

describe("a replaced refresh token", () => {
	test.each([
		["is still off", true],
		["was turned on in between", false],
	])(
		"can be retried for ten seconds, while the setting %s",
		async (_name, anonymous) => {
			const env = setup();
			const first = await env.signInWithApple();
			const second = await pair(await env.refresh(first.refreshToken));
			// Even encrypted, the new pair with its exact times stays out of here.
			expect(
				env.db
					.prepare(
						"SELECT successor FROM ploy_refresh_tokens WHERE used_at IS NOT NULL",
					)
					.all(),
			).toEqual([{ successor: null }]);
			env.runtime.anonymous = anonymous;
			passTime(9000);
			expect(await pair(await env.refresh(first.refreshToken))).toEqual(second);
			passTime(1000);
			const reuse = await env.refresh(first.refreshToken);
			expect(await reuse.json()).toMatchObject({
				code: "refresh_token_reused",
			});
			expect((await env.refresh(second.refreshToken)).status).toBe(401);
		},
	);

	test("gives concurrent requests the same pair", async () => {
		const env = setup();
		const { refreshToken } = await env.signInWithApple();
		const [a, b, c] = await Promise.all(
			[1, 2, 3].map(async () => await pair(await env.refresh(refreshToken))),
		);
		expect(b).toEqual(a);
		expect(c).toEqual(a);
	});

	test("stays valid if the mark cannot be set", async () => {
		const env = setup();
		const { refreshToken } = await env.signInWithApple();
		const { claim } = env.marks;
		env.marks.claim = () => Promise.reject(unavailable());
		expect((await env.refresh(refreshToken)).status).toBe(503);
		env.marks.claim = claim;
		expect((await env.refresh(refreshToken)).status).toBe(200);
	});

	test("still gives the new pair if the mark cannot hold it", async () => {
		const env = setup();
		const { refreshToken } = await env.signInWithApple();
		env.marks.replace = () => Promise.reject(unavailable());
		const renewed = await pair(await env.refresh(refreshToken));
		// A retry cannot get it again, but does not count as theft.
		passTime(MINUTE);
		const retry = await env.refresh(refreshToken);
		expect(await retry.json()).toMatchObject({ code: "invalid_grant" });
		expect((await env.get("/me", renewed.accessToken)).status).toBe(200);
		expect(exactTimes(env)).toEqual([]);
	});

	test("does not end the session if a rotation stopped in between", async () => {
		const env = setup();
		const first = await env.signInWithApple();
		const { execute } = env.runtime.store;
		env.runtime.store.execute = async (sql, params) => {
			if (sql.startsWith("INSERT INTO ploy_refresh_tokens")) {
				throw new Error("stopped");
			}
			await execute(sql, params);
		};
		expect((await env.refresh(first.refreshToken)).status).toBe(500);
		env.runtime.store.execute = execute;
		expect(exactTimes(env)).toEqual([]);
		passTime(MINUTE);
		const retry = await env.refresh(first.refreshToken);
		expect(await retry.json()).toMatchObject({ code: "invalid_grant" });
		expect((await env.get("/me", first.accessToken)).status).toBe(200);
		expect(env.marks.keys().some((key) => key.includes("refresh"))).toBe(false);
	});
});

describe("sessions", () => {
	const signUp = async (env: Env) =>
		await env.post("/signup", {
			email: "ada@example.com",
			password: "correct horse",
		});

	test("a short idle time never ends a session that is in use", async () => {
		const env = setup({ sessionExpiry: 300, sessionUpdateAge: 60 });
		const jar = new Map<string, number>();
		const keep = (response: Response) => {
			for (const name of [SESSION_COOKIE, SESSION_FRESH_COOKIE]) {
				const { value, maxAge } = cookie(response, name);
				if (value) {
					jar.set(name, Date.now() + maxAge * 1000);
				}
			}
		};
		const signedUp = await signUp(env);
		keep(signedUp);
		const { value } = cookie(signedUp);
		for (let minutes = 0; minutes < 150; minutes += 3) {
			passTime(3 * MINUTE);
			expect(jar.get(SESSION_COOKIE)).toBeGreaterThan(Date.now());
			const fresh = jar.get(SESSION_FRESH_COOKIE)! > Date.now();
			const response = await env.me(
				value,
				fresh ? `; ${SESSION_FRESH_COOKIE}=1` : "",
			);
			expect(response.status).toBe(200);
			keep(response);
		}
		expect(exactTimes(env)).toEqual([]);
		passTime(300_000 + HOUR);
		expect((await env.me(value)).status).toBe(401);
	});

	test("a fixed session ends to the second", async () => {
		const env = setup({ sessionExpiry: 3600, sessionUpdateAge: 0 });
		const { value, maxAge } = cookie(await signUp(env));
		expect(maxAge).toBeLessThanOrEqual(3600);
		expect(exactTimes(env)).toEqual([]);
		passTime(3598_000);
		const response = await env.me(value);
		expect(response.status).toBe(200);
		expect(cookie(response).maxAge).toBeLessThanOrEqual(2);
		passTime(2000);
		expect((await env.me(value)).status).toBe(401);
	});

	test("no session is stored for longer than its longest lifetime", async () => {
		const env = setup({
			sessionExpiry: 9000,
			sessionUpdateAge: 60,
			sessionMaxLifetime: 18_000,
		});
		const { value } = cookie(await signUp(env));
		const ends = [];
		for (const time of ["11:40", "14:50"]) {
			vi.setSystemTime(Date.parse(`2026-01-01T${time}:00Z`));
			expect((await env.me(value)).status).toBe(200);
			ends.push(env.db.prepare("SELECT expires_at FROM ploy_sessions").get());
		}
		expect(ends).toEqual([
			{ expires_at: "2026-01-01T15:00:00.000Z" },
			{ expires_at: "2026-01-01T16:00:00.000Z" },
		]);
	});

	test("the longest lifetime counts from the exact sign-in", async () => {
		const env = setup({
			sessionExpiry: 3600,
			sessionUpdateAge: 600,
			sessionMaxLifetime: 7200,
		});
		const { value } = cookie(await signUp(env));
		for (let minutes = 0; minutes < 119; minutes += 7) {
			expect((await env.me(value)).status).toBe(200);
			passTime(7 * MINUTE);
		}
		expect(exactTimes(env)).toEqual([]);
		vi.setSystemTime(START + 7198_000);
		expect((await env.me(value)).status).toBe(200);
		vi.setSystemTime(START + 7200_000);
		expect((await env.me(value)).status).toBe(401);
	});

	test.each([
		["is still off", true],
		["was turned on in between", false],
	])(
		"a native session ends within two hours of its longest lifetime, while the setting %s",
		async (_name, anonymous) => {
			const settings = {
				sessionExpiry: 3600,
				sessionUpdateAge: 600,
				sessionMaxLifetime: 7200,
			};
			const env = setup(settings);
			let session = await env.signInWithApple();
			env.runtime.anonymous = anonymous;
			let ended = 0;
			while (!ended) {
				passTime(10 * MINUTE);
				const response = await env.refresh(session.refreshToken);
				if (response.status === 200) {
					session = await pair(response);
				} else {
					ended = Date.now() - START;
				}
			}
			expect(exactTimes(env).length === 0).toBe(anonymous);
			expect(ended).toBeGreaterThanOrEqual(7200_000);
			expect(ended).toBeLessThanOrEqual(7200_000 + 2 * HOUR + 10 * MINUTE);
		},
	);

	test("only a recent sign-in may link another account", async () => {
		const env = setup();
		const { value } = cookie(await signUp(env));
		const native = await env.signInWithApple(
			{},
			{ email: "grace@example.com" },
		);
		let count = 0;
		const link = async (sessionToken: string) =>
			(
				await env.post("/oauth/apple/id-token", {
					idToken: env.appleToken({ sub: `other-${++count}` }),
					nonce: "nonce",
					link: { sessionToken },
				})
			).status;
		passTime(9 * MINUTE);
		const renewed = await pair(await env.refresh(native.refreshToken));
		expect(await link(value)).toBe(200);
		expect(await link(renewed.accessToken)).toBe(200);
		passTime(MINUTE + 1000);
		expect(await link(value)).toBe(403);
		// Its access token is new, but the sign-in is not.
		expect(await link(renewed.accessToken)).toBe(403);
	});
});

describe("a provider's access token", () => {
	async function signedIn(providerTokenSeconds?: number) {
		vi.setSystemTime(Date.parse("2026-01-01T10:50:00Z"));
		const env = setup({}, { providerTokenSeconds });
		const session = await env.signInWithApple({ authorizationCode: "code" });
		return {
			env,
			read: async () => {
				const response = await env.get(
					"/provider-token/apple",
					session.accessToken,
				);
				expect(response.status).toBe(200);
				return ((await response.json()) as { accessToken: string }).accessToken;
			},
		};
	}

	test("is used until shortly before it expires", async () => {
		const { env, read } = await signedIn();
		passTime(58 * MINUTE);
		expect(await read()).toBe("apple-access");
		passTime(MINUTE);
		expect(await read()).toBe("refreshed-1");
		expect(env.refreshes()).toBe(1);
	});

	test("is refreshed early if its mark is lost, and not again", async () => {
		const { env, read } = await signedIn();
		env.marks.get = ((get) => (key: string) =>
			key.includes(":provider-token:") ? Promise.resolve(null) : get(key))(
			env.marks.get,
		);
		expect(await read()).toBe("apple-access");
		passTime(10 * MINUTE);
		expect(await read()).toBe("refreshed-1");
	});

	test("that lasts long is refreshed up to an hour early, without a mark", async () => {
		vi.setSystemTime(Date.parse("2026-01-01T10:50:00Z"));
		const env = setup(
			{ accessTokenTtl: 86_400 },
			{ providerTokenSeconds: 8 * 3600 },
		);
		const { accessToken } = await env.signInWithApple({
			authorizationCode: "code",
		});
		expect(env.marks.keys().some((key) => key.includes("provider"))).toBe(
			false,
		);
		for (const [time, refreshes] of [
			["17:58", 0],
			["17:59", 1],
		] as const) {
			vi.setSystemTime(Date.parse(`2026-01-01T${time}:30Z`));
			const response = await env.get("/provider-token/apple", accessToken);
			expect(response.status).toBe(200);
			expect(env.refreshes()).toBe(refreshes);
		}
	});

	test("is stored even if its lease cannot be checked any more", async () => {
		const { env, read } = await signedIn(1);
		const { get } = env.marks;
		env.marks.get = (key) =>
			key.includes(":provider-refresh:")
				? Promise.reject(unavailable())
				: get(key);
		expect(await read()).toBe("refreshed-1");
		expect(await read()).toBe("refreshed-1");
		expect(env.refreshes()).toBe(1);
	});

	test("is refreshed once for concurrent requests", async () => {
		const { env, read } = await signedIn(1);
		expect(await Promise.all([read(), read()])).toEqual([
			"refreshed-1",
			"refreshed-1",
		]);
		expect(env.refreshes()).toBe(1);
		expect(env.marks.keys().some((key) => key.includes("refresh"))).toBe(false);
	});
});
