import { createHmac } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { createMemoryRateLimiter } from "./rate-limit.js";
import { createAuthRoutes } from "./routes.js";
import { PLOY_AUTH_TABLES } from "./schema.js";
import { SESSION_COOKIE } from "./tokens.js";

import type {
	AuthEmailMessage,
	AuthRuntime,
	AuthSettings,
	RateLimiter,
} from "./types.js";

/*
 * Ploy Auth as the internal service runs it: the client address and the public
 * origin come from headers only the platform sets. The app's binding sends no
 * address header, so what it passes in the body is the only address known.
 */

const ORIGIN = "https://app.example.com";
const INGRESS_IP = "192.0.2.1";
const VISITOR_A = "198.51.100.1";
const VISITOR_B = "198.51.100.2";
/** Its /64 is the bucket of ` 2001:DB8:1:2::7 `. */
const IPV6_BUCKET = "2001:db8:1:2::/64";
const SECRET = "test-secret";

/** What the handler's `/_ploy/auth/*` proxy sets on every public request. */
const PUBLIC = {
	"X-Ploy-Auth-Transport": "browser",
	"X-Ploy-Client-Ip": INGRESS_IP,
	"X-Ploy-Public-Origin": ORIGIN,
};
/** A binding call that sends an email names the origin its links point to. */
const BINDING_EMAIL = { "X-Ploy-Public-Origin": ORIGIN };
const BINDING = {};

let scope = 0;

function setup(
	settings: Partial<AuthSettings> = {},
	overrides: Partial<AuthRuntime> = {},
) {
	const db = new DatabaseSync(":memory:");
	const sent: AuthEmailMessage[] = [];
	const memory = createMemoryRateLimiter();
	const keys: string[] = [];
	const rateLimiter: RateLimiter = {
		hit: (key, limit, windowSeconds) => {
			keys.push(key.split(":").slice(2).join(":"));
			return memory.hit(key, limit, windowSeconds);
		},
	};
	const id = `binding-ip-${++scope}`;
	const app = createAuthRoutes({
		resolveRuntime: (c): AuthRuntime => {
			const origin = c.req.header("X-Ploy-Public-Origin") ?? null;
			return {
				scope: id,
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
				secret: SECRET,
				settings: {
					passwordEnabled: true,
					passkeyEnabled: false,
					magicLinkEnabled: true,
					emailCodeEnabled: true,
					allowSignups: true,
					requireName: false,
					sessionExpiry: 3600,
					requireEmailVerification: false,
					providers: {},
					...settings,
				},
				authBaseUrl: origin ? `${origin}/_ploy/auth` : null,
				appOrigin: origin,
				isAllowedAppOrigin: (candidate) => candidate === origin,
				clientIp: c.req.header("X-Ploy-Client-Ip") ?? null,
				secureCookies: true,
				rateLimiter,
				rpName: "Test App",
				email: {
					send: (message) => {
						sent.push(message);
						return Promise.resolve();
					},
				},
				...overrides,
			};
		},
	});
	const post = (
		path: string,
		body: Record<string, unknown>,
		headers: Record<string, string> = BINDING,
	) =>
		app.request(path, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body: JSON.stringify(body),
		});
	return { app, db, keys, post, sent };
}

/** The addresses by the keyed hash that stands for them in a limiter key. */
const ADDRESS_OF_HASH = new Map(
	[INGRESS_IP, VISITOR_A, IPV6_BUCKET].map((address) => [
		createHmac("sha256", SECRET).update(address).digest("hex"),
		address,
	]),
);

/** The addresses the per-address limits were counted for. */
function countedFor(keys: string[]): string[] {
	return [
		...new Set(
			keys
				.filter((key) => /^\w+PerIp:/.test(key))
				.map((key) => key.slice(key.indexOf(":") + 1))
				.map((subject) => ADDRESS_OF_HASH.get(subject) ?? subject),
		),
	];
}

const password = "correct horse battery";

type Call = [name: string, path: string, body: Record<string, string>];

/** The calls that send an email: 3 in 15 minutes for one address. */
const EMAIL_CALLS: Call[] = [
	["sign-up", "/signup", { password }],
	["an email code", "/email-code", {}],
	["a password reset", "/password/forgot", {}],
];

/** Calls refused after the limit was counted: 30 in 5 minutes per address. */
const CREDENTIAL_CALLS: Call[] = [
	["sign-up", "/signup", { password: "short" }],
	["code entry", "/email-code/verify", { code: "000000" }],
	["a reset token", "/password/reset", { token: "unknown", password }],
];

describe("an address passed through the app's binding", () => {
	it.each(EMAIL_CALLS)(
		"gives each visitor their own email limit for %s",
		async (_name, path, body) => {
			const { post } = setup();
			const send = (n: number, clientIp: string) =>
				post(
					path,
					{ ...body, email: `v${n}@example.com`, clientIp },
					BINDING_EMAIL,
				);
			for (let i = 0; i < 3; i++) {
				expect((await send(i, VISITOR_A)).status).toBe(200);
			}
			const refused = await send(3, VISITOR_A);
			expect(refused.status).toBe(429);
			expect(refused.headers.get("Retry-After")).toBeTruthy();
			expect((await send(4, VISITOR_B)).status).toBe(200);
		},
	);

	it.each(CREDENTIAL_CALLS)(
		"gives each visitor their own attempt limit for %s",
		async (_name, path, body) => {
			const { post } = setup();
			const attempt = (clientIp: string) =>
				post(path, { email: "v@example.com", ...body, clientIp });
			for (let i = 0; i < 30; i++) {
				expect((await attempt(VISITOR_A)).status).toBe(400);
			}
			expect((await attempt(VISITOR_A)).status).toBe(429);
			expect((await attempt(VISITOR_B)).status).toBe(400);
		},
	);

	it.each([...EMAIL_CALLS, ...CREDENTIAL_CALLS])(
		"counts %s for the canonical address (%s)",
		async (_name, path, body) => {
			const { keys, post } = setup();
			await post(
				path,
				{ email: "v@example.com", ...body, clientIp: " 2001:DB8:1:2::7 " },
				BINDING_EMAIL,
			);
			expect(countedFor(keys)).toEqual([IPV6_BUCKET]);
		},
	);
});

describe("a binding call without a usable address", () => {
	it.each([...EMAIL_CALLS, ...CREDENTIAL_CALLS])(
		"counts %s for one shared bucket, like sign-in (%s)",
		async (_name, path, body) => {
			for (const clientIp of [
				undefined,
				null,
				"",
				"not an address",
				"198.51.100.1, 198.51.100.2",
				"198.51.100.1:443",
				["198.51.100.1"],
				"1".repeat(65),
			]) {
				const { keys, post } = setup();
				await post(
					path,
					{ email: "v@example.com", ...body, clientIp },
					BINDING_EMAIL,
				);
				expect(countedFor(keys)).toEqual(["unknown"]);
				keys.length = 0;
				await post("/signin", { email: "v@example.com", password, clientIp });
				expect(countedFor(keys)).toEqual(["unknown"]);
			}
		},
	);
});

describe("a public request that names an address", () => {
	it.each([
		...EMAIL_CALLS,
		...CREDENTIAL_CALLS,
		["a sign-in link", "/magic-link", {}],
		["a verification resend", "/email/verify/request", {}],
	] satisfies Call[])(
		"counts %s for the address the ingress saw (%s)",
		async (_name, path, body) => {
			const { keys, post } = setup();
			// No Origin, Sec-Fetch-* or X-Forwarded-Host: only the proxy's marker.
			await post(
				path,
				{ email: "v@example.com", ...body, clientIp: VISITOR_A },
				PUBLIC,
			);
			expect(countedFor(keys)).toEqual([INGRESS_IP]);
		},
	);

	it("gets no token pair from sign-up", async () => {
		const { post } = setup();
		const response = await post(
			"/signup",
			{ email: "v@example.com", password, transport: "token" },
			PUBLIC,
		);
		expect(response.status).toBe(200);
		expect(await response.json()).not.toHaveProperty("session");
		expect(response.headers.get("Set-Cookie")).toContain(SESSION_COOKIE);
	});
});

describe("limits per email address", () => {
	it.each([
		["an email code", "/email-code"],
		["a password reset", "/password/forgot"],
	])("hold for %s whatever address is passed", async (_name, path) => {
		const { post } = setup();
		const send = (n: number) =>
			post(
				path,
				{ email: "one@example.com", clientIp: `198.51.100.${n + 1}` },
				BINDING_EMAIL,
			);
		for (let i = 0; i < 3; i++) {
			expect((await send(i)).status).toBe(200);
		}
		expect((await send(3)).status).toBe(429);
	});

	it("hold for sign-up after other emails to the address", async () => {
		const { post } = setup();
		for (let i = 0; i < 3; i++) {
			await post(
				"/email-code",
				{ email: "one@example.com", clientIp: `198.51.100.${i + 1}` },
				BINDING_EMAIL,
			);
		}
		const signup = await post(
			"/signup",
			{ email: "one@example.com", password, clientIp: "198.51.100.9" },
			BINDING_EMAIL,
		);
		expect(signup.status).toBe(429);
	});
});

describe("sign-up through the binding", () => {
	it("works unchanged without options", async () => {
		const { keys, post, sent } = setup({ requireEmailVerification: true });
		for (let i = 0; i < 4; i++) {
			const response = await post("/signup", {
				email: `old${i}@example.com`,
				password,
				metadata: { name: "Ada" },
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				user: { email: `old${i}@example.com`, metadata: { name: "Ada" } },
				emailVerificationRequired: true,
			});
		}
		expect(sent).toHaveLength(0);
		expect([...new Set(keys)]).toEqual(["credentialPerIp:unknown"]);
	});

	it("returns a token pair when asked for one", async () => {
		const { app, post } = setup();
		const response = await post("/signup", {
			email: "ada@example.com",
			password,
			transport: "token",
			clientIp: VISITOR_A,
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("Set-Cookie") ?? "").not.toContain(
			SESSION_COOKIE,
		);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		const { session } = (await response.json()) as {
			session: { accessToken: string };
		};
		const me = await app.request("/me", {
			headers: { Authorization: `Bearer ${session.accessToken}` },
		});
		expect(await me.json()).toMatchObject({
			user: { email: "ada@example.com" },
		});
	});

	it("starts no session before a required verification", async () => {
		const { post, sent } = setup({ requireEmailVerification: true });
		const response = await post(
			"/signup",
			{
				email: "ada@example.com",
				password,
				transport: "token",
				clientIp: VISITOR_A,
			},
			BINDING_EMAIL,
		);
		const body = await response.json();
		expect(body).toMatchObject({ emailVerificationRequired: true });
		expect(body).not.toHaveProperty("session");
		expect(response.headers.get("Set-Cookie")).toBeNull();
		expect(sent).toHaveLength(1);
		expect(sent[0]?.text).toContain(`${ORIGIN}/_ploy/auth/email/verify?token=`);
	});
});

describe("hooks and screening of a binding call", () => {
	function withHooks() {
		const events: [string, string | null][] = [];
		const record = (name: string, event: object) => {
			events.push([name, (event as { ip: string | null }).ip]);
		};
		const hooks: AuthRuntime["hooks"] = {
			before: (name, event) => {
				record(name, event);
				return Promise.resolve({ allow: true, message: null });
			},
			after: (name, event) => {
				record(name, event);
				return Promise.resolve();
			},
		};
		return { hooks, events };
	}

	it("get the passed address for sign-up", async () => {
		const { hooks, events } = withHooks();
		const { post } = setup({}, { hooks });
		await post("/signup", {
			email: "ada@example.com",
			password,
			clientIp: VISITOR_A,
		});
		expect(events).toEqual([
			["beforeSignUp", VISITOR_A],
			["afterSignUp", VISITOR_A],
			["afterSignIn", VISITOR_A],
		]);
	});

	it("get the passed address for an email code", async () => {
		const { hooks, events } = withHooks();
		const { post, sent } = setup({}, { hooks });
		const signIn = async () => {
			await post(
				"/email-code",
				{ email: "ada@example.com", clientIp: VISITOR_A },
				BINDING_EMAIL,
			);
			await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0));
			const code = /\b\d{6}\b/.exec(sent.pop()?.text ?? "")?.[0];
			const response = await post("/email-code/verify", {
				email: "ada@example.com",
				code,
				transport: "token",
				clientIp: VISITOR_B,
			});
			expect(await response.json()).toHaveProperty("session.accessToken");
		};
		await signIn();
		expect(events).toContainEqual(["beforeSignUp", VISITOR_B]);
		expect(events).not.toContainEqual(["beforeSignIn", VISITOR_B]);
		await signIn();
		expect(events).toContainEqual(["beforeSignIn", VISITOR_B]);
	});

	it("get the passed address for a password reset", async () => {
		const { hooks, events } = withHooks();
		const { post, sent } = setup({}, { hooks });
		await post("/signup", { email: "ada@example.com", password });
		await post(
			"/password/forgot",
			{ email: "ada@example.com", clientIp: VISITOR_A },
			BINDING_EMAIL,
		);
		await vi.waitFor(() => expect(sent).toHaveLength(1));
		const link = /https:\/\/\S+/.exec(sent[0]?.text ?? "")?.[0] ?? "";
		expect(link).toContain(`${ORIGIN}/_ploy/auth/reset-password?token=`);
		const reset = await post("/password/reset", {
			token: new URL(link).searchParams.get("token"),
			password: "another long password",
			clientIp: VISITOR_B,
		});
		expect(await reset.json()).toEqual({ success: true });
		expect(events).toContainEqual(["afterPasswordReset", VISITOR_B]);
	});

	it("screens the visitor's address, not the app's", async () => {
		const isAbusiveIp = vi.fn((ip: string) =>
			Promise.resolve(ip === VISITOR_A),
		);
		const { post } = setup({ blockAbusiveIps: true }, { isAbusiveIp });
		const signup = (email: string, clientIp: string) =>
			post("/signup", { email, password, clientIp });
		const blocked = await signup("a@example.com", VISITOR_A);
		expect(await blocked.json()).toMatchObject({ code: "ip_blocked" });
		expect((await signup("b@example.com", VISITOR_B)).status).toBe(200);
	});
});

describe("what a binding call answers about accounts", () => {
	it.each([
		["an email code", "/email-code"],
		["a password reset", "/password/forgot"],
	])("is the same for %s with and without one", async (_name, path) => {
		const { post } = setup();
		await post("/signup", { email: "known@example.com", password });
		const answers = [];
		for (const email of ["known@example.com", "unknown@example.com"]) {
			const response = await post(
				path,
				{ email, clientIp: VISITOR_A },
				BINDING_EMAIL,
			);
			answers.push([response.status, await response.text()]);
		}
		expect(answers[0]).toEqual([200, '{"success":true}']);
		expect(answers[1]).toEqual(answers[0]);
	});
});
