import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
	createAuthRoutes,
	createMemoryRateLimiter,
	PLOY_AUTH_TABLES,
	type AuthRuntime,
} from "@meetploy/tools/auth";

import { databaseStore } from "./index.js";

vi.mock("@/redis.js", () => ({ redisClient: {} }));

interface Sent {
	query: string;
	params: unknown[];
	budgetMs: number;
}
/** What happens to a session-ending write: `lost` ones are applied or not. */
type Fate = "answer" | "lost" | "applied, lost" | "refused" | "unreachable";

let db: DatabaseSync;
let sent: Sent[];
let fates: Fate[];
let events: string[];
let app: ReturnType<typeof createAuthRoutes>;
let scope = 0;

const failure = (code: string) =>
	Response.json(
		{ success: false, error: "fixture" },
		{ status: 500, headers: { "X-Ploy-Error-Code": code } },
	);

beforeEach(() => {
	db = new DatabaseSync(":memory:");
	sent = [];
	fates = [];
	events = [];
	// The DB service, without a network.
	vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
		const body = JSON.parse(init.body as string) as {
			method: string;
			query: string;
			params?: SQLInputValue[];
		};
		if (body.method === "exec") {
			db.exec(body.query);
			return Promise.resolve(Response.json({ success: true, results: [] }));
		}
		const run = () => db.prepare(body.query).all(...(body.params ?? []));
		if (!/SET revoked = 1/.test(body.query)) {
			return Promise.resolve(Response.json({ success: true, results: run() }));
		}
		sent.push({
			query: body.query,
			params: body.params ?? [],
			budgetMs: Number(new Headers(init.headers).get("X-Ploy-Db-Budget-Ms")),
		});
		switch (fates.shift() ?? "answer") {
			case "lost":
				return Promise.resolve(failure("timeout"));
			case "applied, lost":
				run();
				return Promise.resolve(failure("timeout"));
			case "refused":
				return Promise.resolve(failure("invalid_input"));
			case "unreachable":
				return Promise.reject(new TypeError("fetch failed"));
			case "answer":
				return Promise.resolve(
					Response.json({ success: true, results: run() }),
				);
		}
	});
	const runtime: AuthRuntime = {
		scope: `session-end-${++scope}`,
		store: databaseStore("fixture"),
		tables: PLOY_AUTH_TABLES,
		secret: "secret",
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
		},
		authBaseUrl: "https://app.example.com/_ploy/auth",
		appOrigin: "https://app.example.com",
		isAllowedAppOrigin: () => false,
		clientIp: null,
		secureCookies: true,
		rateLimiter: createMemoryRateLimiter(),
		rpName: "Acme",
		hooks: {
			before: () => Promise.resolve({ allow: true, message: null }),
			after: (name) => {
				events.push(name);
				return Promise.resolve();
			},
		},
	};
	app = createAuthRoutes({ resolveRuntime: () => runtime });
	app.onError((_error, c) => c.json({ error: "failed" }, 500));
});

afterEach(() => vi.unstubAllGlobals());

const post = async (path: string, body: unknown, token?: string) =>
	await app.request(path, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		},
		body: JSON.stringify(body),
	});

async function signUp(email: string): Promise<string> {
	const response = await post("/signup", {
		email,
		password: "password123",
		transport: "token",
	});
	const { session } = (await response.json()) as {
		session: { accessToken: string };
	};
	return session.accessToken;
}

const status = async (token: string) =>
	(
		await app.request("/me", {
			headers: { Authorization: `Bearer ${token}` },
		})
	).status;

const routes = [
	["/token/revoke", (token: string) => post("/token/revoke", { token })],
	["/signout", (token: string) => post("/signout", {}, token)],
] as const;

for (const [path, end] of routes) {
	it.each(["lost", "applied, lost", "unreachable"] as const)(
		`${path} repeats a write that is %s, once and unchanged`,
		async (fate) => {
			const [mine, other] = [
				await signUp("a@example.com"),
				await signUp("b@example.com"),
			];
			fates = [fate];
			expect((await end(mine)).status).toBe(200);
			expect(sent).toHaveLength(2);
			expect(sent[1].query).toBe(sent[0].query);
			expect(sent[1].params).toEqual(sent[0].params);
			expect(sent[0].budgetMs).toBe(3000);
			expect(sent[1].budgetMs).toBeLessThanOrEqual(9500);
			expect(await status(mine)).toBe(401);
			expect(await status(other)).toBe(200);
			expect(events.filter((name) => name === "afterSignOut")).toHaveLength(1);
		},
	);

	it(`${path} fails honestly after a second silence`, async () => {
		const token = await signUp("a@example.com");
		fates = ["lost", "lost", "answer"];
		expect((await end(token)).status).toBe(500);
		expect(sent).toHaveLength(2);
		expect(await status(token)).toBe(200);
		expect(events).not.toContain("afterSignOut");
	});

	it(`${path} does not repeat a refused write`, async () => {
		const token = await signUp("a@example.com");
		fates = ["refused"];
		expect((await end(token)).status).toBe(500);
		expect(sent).toHaveLength(1);
	});

	it(`${path} sends a write that is answered once`, async () => {
		const token = await signUp("a@example.com");
		expect((await end(token)).status).toBe(200);
		expect(sent).toHaveLength(1);
	});
}

it.each([
	[3000, [3000, 6500]],
	[6500, [3000, 3000]],
	[8000.5, [3000, 1499]],
	[9499, [3000, 1]],
	[9499.5, [3000]],
	[9500, [3000]],
	[12_000, [3000]],
])(
	"gives the second try only what is left after %s ms",
	async (elapsed, budgets) => {
		const token = await signUp("a@example.com");
		const clock = vi.spyOn(performance, "now");
		// A whole number, so that adding to it and subtracting it is exact.
		const start = 1024;
		const { fetch } = globalThis;
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			const response = await fetch(url, init);
			if (response.status === 500) {
				clock.mockReturnValue(start + elapsed);
			}
			return response;
		});
		clock.mockReturnValue(start);
		fates = ["lost"];
		const { status: code } = await post("/token/revoke", { token });
		clock.mockRestore();
		expect(sent.map(({ budgetMs }) => budgetMs)).toEqual(budgets);
		expect(code).toBe(budgets.length === 2 ? 200 : 500);
		expect(await status(token)).toBe(budgets.length === 2 ? 401 : 200);
		expect(events.filter((name) => name === "afterSignOut")).toHaveLength(
			budgets.length - 1,
		);
	},
);

it("sends no other write twice", async () => {
	const { fetch } = globalThis;
	let inserts = 0;
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		if (String(init.body).includes("INSERT INTO ploy_users")) {
			inserts++;
			return failure("timeout");
		}
		return await fetch(url, init);
	});
	const response = await post("/signup", {
		email: "a@example.com",
		password: "password123",
		transport: "token",
	});
	expect(response.status).toBe(500);
	expect(inserts).toBe(1);
});
