import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { createContext, runInContext } from "node:vm";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMemoryRateLimiter } from "./rate-limit.js";
import { createAuthRoutes } from "./routes.js";
import { PLOY_AUTH_TABLES } from "./schema.js";
import { SESSION_COOKIE } from "./tokens.js";

import type { AuthEmailMessage, AuthRuntime } from "./types.js";

const BASE = "https://app.example.com/_ploy/auth/";
const RETURN_TO = "/authorize?state=s%201&next=%2Fx";
const DESTINATION = `https://app.example.com${RETURN_TO}`;
const A = { email: "a@example.com", password: "password123" };
const B = { email: "b@example.com", password: "password456" };
const C = { email: "c@example.com", password: "password789" };

let scope = 0;

function setup() {
	const db = new DatabaseSync(":memory:");
	const inbox: AuthEmailMessage[] = [];
	const runtime: AuthRuntime = {
		scope: `continue-${++scope}`,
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
			magicLinkEnabled: false,
			emailCodeEnabled: false,
			allowSignups: true,
			requireName: false,
			sessionExpiry: 3600,
			requireEmailVerification: true,
			providers: {},
		},
		authBaseUrl: BASE.slice(0, -1),
		appOrigin: "https://app.example.com",
		isAllowedAppOrigin: (origin) => origin === "https://app.example.com",
		clientIp: "203.0.113.1",
		secureCookies: true,
		rateLimiter: createMemoryRateLimiter(),
		rpName: "Acme",
		email: {
			send: (message) => {
				inbox.push(message);
				return Promise.resolve();
			},
		},
		hooks: {
			before: () => Promise.resolve({ allow: true, message: null }),
			after: () => Promise.resolve(),
		},
	};
	const app = createAuthRoutes({ resolveRuntime: () => runtime });
	const verify = (email: string) => {
		const text = inbox.find(({ to }) => to === email)!.text;
		const link = new URL(/https:\/\/\S+/.exec(text)![0]);
		return `/${link.href.slice(BASE.length)}`;
	};
	return { app, db, runtime, verify };
}

type App = ReturnType<typeof setup>["app"];

/** Tabs of one browser share its cookies. */
function openBrowser(app: App) {
	const jar = new Map<string, string>();
	/** `arrives` keeps the response, with its cookies, on the way back. */
	const request = async (
		path: string,
		init: RequestInit = {},
		arrives?: Promise<unknown>,
	) => {
		const headers = new Headers(init.headers);
		headers.set("Origin", "https://app.example.com");
		headers.set("Sec-Fetch-Site", "same-origin");
		headers.set(
			"Cookie",
			[...jar].map(([name, value]) => `${name}=${value}`).join("; "),
		);
		const response = await app.request(path, { ...init, headers });
		await arrives;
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
	const post = async (path: string, body: unknown) =>
		await request(path, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	return {
		request,
		post,
		cookies: () => Object.fromEntries(jar),
		forget: (name: string) => jar.delete(name),
		session: () => jar.get(SESSION_COOKIE),
		user: async () => {
			const response = await request("/me");
			return response.ok
				? ((await response.json()) as { user: { email: string } }).user.email
				: null;
		},
	};
}

class FakeElement {
	public hidden = true;
	public disabled = false;
	public textContent = "";
	public values: Record<string, string> = {};
	private readonly listeners = new Map<string, (event: unknown) => void>();
	public addEventListener(name: string, listener: (event: unknown) => void) {
		this.listeners.set(name, listener);
	}
	public emit(name: string) {
		// As in a browser, a disabled button does nothing.
		if (!this.disabled) {
			this.listeners.get(name)?.({ preventDefault: () => undefined });
		}
	}
}

const BUTTONS = ["submit", "continue", "waiting-back", "resend"];

/** Lets everything run that waits for no timer. */
async function flush() {
	await new Promise<void>((resolve) => {
		setImmediate(resolve);
	});
}

/** A response that stays on its way back until `arrive` is called. */
function onItsWay() {
	let arrive: () => void = () => undefined;
	let answered = false;
	const gate = new Promise<void>((resolve) => {
		arrive = resolve;
	});
	return {
		/** Awaited once the server has answered. */
		arrives: {
			then: (...callbacks: Parameters<typeof gate.then>) => {
				answered = true;
				return gate.then(...callbacks);
			},
		} as Promise<void>,
		answered: async () => {
			while (!answered) {
				await flush();
			}
		},
		arrive: () => arrive(),
	};
}

/** Runs the script of a rendered page in a tab, without a browser. */
async function openTab(
	browser: ReturnType<typeof openBrowser>,
	mode: "sign-in" | "sign-up" = "sign-up",
	returnTo = RETURN_TO,
) {
	const address = `${mode}?redirectTo=${encodeURIComponent(returnTo)}`;
	const html = await (await browser.request(`/${address}`)).text();
	const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1];
	const elements = new Map(
		["ploy-auth-config", "error", "notice", "form", "waiting", ...BUTTONS]
			.filter((id) => id === "submit" || html.includes(`id="${id}"`))
			.map((id) => [id, new FakeElement()]),
	);
	const element = (id: string) => elements.get(id)!;
	element("form").hidden = false;
	element("ploy-auth-config").textContent =
		/id="ploy-auth-config">(.*?)<\/script>/.exec(html)![1];
	const open = new Set<Promise<unknown>>();
	const requests: string[] = [];
	const visited: string[] = [];
	const held = new Map<string, Promise<void>>();
	let online = true;
	const context = createContext({
		document: {
			getElementById: (id: string) => elements.get(id) ?? null,
			querySelectorAll: (selector: string) =>
				selector === "button"
					? BUTTONS.flatMap((id) => elements.get(id) ?? [])
					: [],
			querySelector: () => null,
		},
		window: {},
		location: {
			href: BASE + address,
			assign: (to: string | URL) => visited.push(String(to)),
		},
		URL,
		setTimeout,
		clearTimeout,
		fetch: async (url: URL, init: RequestInit) => {
			const path = url.href.slice(BASE.length - 1);
			requests.push(path);
			if (!online) {
				throw new TypeError("offline");
			}
			const sent = browser.request(path, init, held.get(path));
			open.add(sent);
			return await sent.finally(() => open.delete(sent));
		},
		FormData: class {
			public constructor(private readonly form: FakeElement) {}
			public get(name: string) {
				return this.form.values[name] ?? null;
			}
			public has(name: string) {
				return name in this.form.values;
			}
		},
	});
	runInContext(script, context);
	/** Until every request has changed the page. */
	const settle = async () => {
		await flush();
		while (open.size > 0) {
			await Promise.all(open);
			await flush();
		}
	};
	const message = (id: "notice" | "error") =>
		element(id).hidden ? null : element(id).textContent;
	return {
		requests,
		visited,
		settle,
		notice: () => message("notice"),
		error: () => message("error"),
		waiting: () => elements.get("waiting")?.hidden === false,
		formShown: () => !element("form").hidden,
		canContinue: () =>
			!element("continue").disabled && !element("continue").hidden,
		/** What the page keeps for Continue. */
		kept: () => runInContext("submitted", context) as typeof A | null,
		fill: (values: typeof A) => {
			element("form").values = { ...values };
		},
		/** Keeps the answers of `path` on their way until they are let through. */
		hold: (path: string) => {
			const response = onItsWay();
			held.set(path, response.arrives);
			return response;
		},
		offline: (value: boolean) => {
			online = !value;
		},
		start: (id: "form" | "continue" | "resend") =>
			element(id).emit(id === "form" ? "submit" : "click"),
		click: async (id: "continue" | "waiting-back" | "resend") => {
			element(id).emit("click");
			await settle();
		},
		submit: async (values: typeof A) => {
			element("form").values = { ...values };
			element("form").emit("submit");
			await settle();
		},
	};
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
});

afterEach(() => {
	vi.useRealTimers();
});

/** Signs a verified account in, as another tab of the browser would. */
async function signInElsewhere(
	{ app, db }: ReturnType<typeof setup>,
	browser: ReturnType<typeof openBrowser>,
	account: typeof A,
) {
	await openBrowser(app).post("/signup", account);
	db.prepare("UPDATE ploy_users SET email_verified = 1 WHERE email = ?").run(
		account.email,
	);
	expect((await browser.post("/signin", account)).status).toBe(200);
	expect(await browser.user()).toBe(account.email);
}

const sessions = ({ db }: ReturnType<typeof setup>) =>
	db.prepare("SELECT id FROM ploy_sessions").all().length;

describe("Continue after a sign-up that waits for its address", () => {
	it.each([false, true])(
		"signs in with one click after another device verified (link limited to one browser: %s)",
		async (verificationLinkSameBrowser) => {
			const env = setup();
			env.runtime.settings = {
				...env.runtime.settings,
				verificationLinkSameBrowser,
			};
			const browser = openBrowser(env.app);
			const tab = await openTab(browser);
			expect(tab.waiting()).toBe(false);
			await tab.submit({ ...A, email: " A@example.com " });
			expect(tab.waiting()).toBe(true);
			expect(tab.formShown()).toBe(false);
			expect(tab.notice()).toContain("come back here and select Continue");

			const phone = openBrowser(env.app);
			const link = env.verify(A.email);
			await phone.request(link);
			if (verificationLinkSameBrowser) {
				const [path, query] = link.split("?");
				await phone.request(path, {
					method: "POST",
					headers: { "Content-Type": "application/x-www-form-urlencoded" },
					body: query,
				});
			}
			const before = sessions(env);
			const cookies = browser.cookies();
			await vi.advanceTimersByTimeAsync(60 * 60_000);
			await tab.settle();
			// The page does nothing by itself.
			expect(tab.requests).toEqual(["/signup"]);
			expect(tab.visited).toEqual([]);
			expect(browser.cookies()).toEqual(cookies);

			await tab.click("continue");
			expect(tab.visited).toEqual([DESTINATION]);
			expect(await browser.user()).toBe(A.email);
			expect(sessions(env)).toBe(before + 1);
		},
	);

	it.each(["/app", "/app?a=1&b=%20#part"])(
		"goes to the return address %s unchanged",
		async (returnTo) => {
			const env = setup();
			const tab = await openTab(openBrowser(env.app), "sign-up", returnTo);
			await tab.submit(A);
			await openBrowser(env.app).request(env.verify(A.email));
			await tab.click("continue");
			expect(tab.visited).toEqual([`https://app.example.com${returnTo}`]);
		},
	);

	it("says when the address is not verified yet and pauses for a moment", async () => {
		const env = setup();
		const browser = openBrowser(env.app);
		const tab = await openTab(browser);
		await tab.submit(A);
		await tab.click("continue");
		expect(tab.notice()).toContain("Not verified yet");
		expect(tab.waiting()).toBe(true);
		expect(browser.session()).toBeUndefined();
		const { length } = tab.requests;
		expect(tab.canContinue()).toBe(false);
		await tab.click("continue");
		expect(tab.requests).toHaveLength(length);
		await vi.advanceTimersByTimeAsync(5000);
		await openBrowser(env.app).request(env.verify(A.email));
		await tab.click("continue");
		expect(tab.visited).toEqual([DESTINATION]);
	});

	it("starts one session for several clicks", async () => {
		const env = setup();
		const browser = openBrowser(env.app);
		const tab = await openTab(browser);
		await tab.submit(A);
		await openBrowser(env.app).request(env.verify(A.email));
		const before = sessions(env);
		const response = tab.hold("/signin");
		tab.start("continue");
		tab.start("continue");
		await response.answered();
		tab.start("continue");
		response.arrive();
		await tab.settle();
		await tab.click("continue");
		expect(tab.requests).toEqual(["/signup", "/signin"]);
		expect(tab.visited).toEqual([DESTINATION]);
		expect(sessions(env)).toBe(before + 1);
	});

	it("does not let an old pause enable the button during a sign-in", async () => {
		const env = setup();
		const browser = openBrowser(env.app);
		const tab = await openTab(browser);
		await tab.submit(A);
		await tab.click("continue");
		expect(tab.notice()).toContain("Not verified yet");
		await tab.click("waiting-back");
		await tab.submit(B);
		await openBrowser(env.app).request(env.verify(B.email));
		const before = sessions(env);
		const response = tab.hold("/signin");
		tab.start("continue");
		await response.answered();
		await vi.advanceTimersByTimeAsync(5000);
		expect(tab.canContinue()).toBe(false);
		tab.start("continue");
		response.arrive();
		await tab.settle();
		expect(tab.visited).toEqual([DESTINATION]);
		expect(sessions(env)).toBe(before + 1);
	});

	it("leaves the way on to the link's tab in the same browser", async () => {
		const env = setup();
		const browser = openBrowser(env.app);
		const tab = await openTab(browser);
		await tab.submit(A);
		const link = await browser.request(env.verify(A.email));
		expect(link.headers.get("Location")).toBe(
			`${DESTINATION}&ploy_auth_status=email_verified`,
		);
		const cookies = browser.cookies();
		await tab.click("continue");
		expect(tab.notice()).toContain("already signed in");
		expect(tab.visited).toEqual([]);
		expect(browser.cookies()).toEqual(cookies);
		expect(sessions(env)).toBe(1);
	});

	it("leaves another account alone that signed in meanwhile", async () => {
		const env = setup();
		const browser = openBrowser(env.app);
		const tab = await openTab(browser);
		await tab.submit(A);
		await openBrowser(env.app).request(env.verify(A.email));
		await signInElsewhere(env, browser, B);
		const session = browser.session();
		const before = sessions(env);
		await tab.click("continue");
		expect(tab.notice()).toContain(`signed in as ${B.email}`);
		expect(tab.visited).toEqual([]);
		expect(browser.session()).toBe(session);
		expect(sessions(env)).toBe(before);
	});

	it.each(["due for a refresh", "ended"])(
		"leaves a newer session alone when the one it saw was %s",
		async (state) => {
			const env = setup();
			const browser = openBrowser(env.app);
			const tab = await openTab(browser);
			await tab.submit(A);
			await signInElsewhere(env, browser, B);
			// `/me` would answer with a session cookie in both cases.
			if (state === "ended") {
				env.db.prepare("UPDATE ploy_sessions SET revoked = 1").run();
			} else {
				browser.forget("ploy_session_fresh");
			}
			const answers = ["/me", "/signin"].map((path) => tab.hold(path));
			tab.start("continue");
			await Promise.race(answers.map((answer) => answer.answered()));
			await signInElsewhere(env, browser, C);
			const session = browser.session();
			answers.forEach((answer) => answer.arrive());
			await tab.settle();
			expect(browser.session()).toBe(session);
			expect(await browser.user()).toBe(C.email);
			expect(tab.visited).toEqual([]);
		},
	);

	it("continues each of two tabs with its own account only", async () => {
		const env = setup();
		const browser = openBrowser(env.app);
		const [first, second] = [await openTab(browser), await openTab(browser)];
		await first.submit(A);
		await second.submit(B);
		await openBrowser(env.app).request(env.verify(A.email));
		await second.click("continue");
		expect(second.notice()).toContain("Not verified yet");
		await first.click("continue");
		expect(first.visited).toEqual([DESTINATION]);
		expect(await browser.user()).toBe(A.email);
		await openBrowser(env.app).request(env.verify(B.email));
		await vi.advanceTimersByTimeAsync(5000);
		await second.click("continue");
		expect(second.visited).toEqual([]);
		expect(await browser.user()).toBe(A.email);
	});

	it("refuses the old password after it was reset", async () => {
		const env = setup();
		const browser = openBrowser(env.app);
		const tab = await openTab(browser);
		await tab.submit(A);
		await openBrowser(env.app).request(env.verify(A.email));
		env.db.prepare("UPDATE ploy_users SET password_hash = 'changed'").run();
		await tab.click("continue");
		expect(tab.error()).toBe("Invalid credentials");
		expect(tab.visited).toEqual([]);
		expect(browser.session()).toBeUndefined();
	});

	it("shows a refusal or a failure and can be tried again", async () => {
		const env = setup();
		const browser = openBrowser(env.app);
		const tab = await openTab(browser);
		await tab.submit(A);
		await openBrowser(env.app).request(env.verify(A.email));
		const before = sessions(env);
		const { hooks } = env.runtime;
		env.runtime.hooks = {
			...hooks!,
			before: () => Promise.resolve({ allow: false, message: "Not today" }),
		};
		await tab.click("continue");
		expect(tab.error()).toBe("Not today");
		env.runtime.hooks = hooks;
		tab.offline(true);
		await tab.click("continue");
		expect(tab.error()).toBe("offline");
		tab.offline(false);
		const { query } = env.runtime.store;
		env.runtime.store.query = () => Promise.reject(new Error("no answer"));
		env.app.onError((_error, c) => c.json({}, 500));
		await tab.click("continue");
		expect(tab.error()).toBe("Something went wrong");
		env.runtime.store.query = query;
		expect(tab.visited).toEqual([]);
		expect(browser.session()).toBeUndefined();
		expect(sessions(env)).toBe(before);
		await tab.click("continue");
		expect(tab.visited).toEqual([DESTINATION]);
	});

	it("continues as the submitted account when autofill changes the hidden form", async () => {
		const env = setup();
		const browser = openBrowser(env.app);
		await signInElsewhere(env, openBrowser(env.app), B);
		const tab = await openTab(browser);
		await tab.submit(A);
		await openBrowser(env.app).request(env.verify(A.email));
		tab.fill(B);
		const response = tab.hold("/signin");
		tab.start("continue");
		await response.answered();
		tab.fill(C);
		response.arrive();
		await tab.settle();
		expect(await browser.user()).toBe(A.email);
		expect(tab.visited).toEqual([DESTINATION]);
	});

	it.each(["success", "same account", "another account"])(
		"keeps the password no longer than it is needed: %s",
		async (outcome) => {
			const env = setup();
			const browser = openBrowser(env.app);
			const tab = await openTab(browser);
			expect(tab.kept()).toBeNull();
			await tab.submit(A);
			await tab.click("continue");
			expect(tab.notice()).toContain("Not verified yet");
			expect(tab.kept()).toEqual(A);
			await vi.advanceTimersByTimeAsync(5000);
			await (
				outcome === "same account" ? browser : openBrowser(env.app)
			).request(env.verify(A.email));
			if (outcome === "another account") {
				await signInElsewhere(env, browser, B);
			}
			await tab.click("continue");
			expect(tab.kept()).toBeNull();
			expect(tab.canContinue()).toBe(false);
			expect(tab.visited).toEqual(outcome === "success" ? [DESTINATION] : []);
			const { length } = tab.requests;
			await tab.click("continue");
			expect(tab.requests).toHaveLength(length);
			if (outcome !== "success") {
				// The step works again for another sign-up.
				await browser.post("/signout", {});
				await tab.click("waiting-back");
				await tab.submit(C);
				expect(tab.canContinue()).toBe(true);
				await openBrowser(env.app).request(env.verify(C.email));
				await tab.click("continue");
				expect(tab.visited).toEqual([DESTINATION]);
			}
		},
	);

	it("goes back to the form for a different email", async () => {
		const env = setup();
		const tab = await openTab(openBrowser(env.app));
		await tab.submit(A);
		await tab.click("waiting-back");
		expect(tab.waiting()).toBe(false);
		expect(tab.formShown()).toBe(true);
		expect(tab.notice()).toBeNull();
		await tab.submit(B);
		expect(tab.waiting()).toBe(true);
		await openBrowser(env.app).request(env.verify(B.email));
		await tab.click("continue");
		expect(tab.visited).toEqual([DESTINATION]);
	});
});

describe("an answer that comes after the form was changed", () => {
	it.each(["success", "failure"])(
		"of a sign-up (%s) has no effect",
		async (outcome) => {
			const env = setup();
			if (outcome === "failure") {
				await openBrowser(env.app).post("/signup", A);
			}
			const browser = openBrowser(env.app);
			const tab = await openTab(browser);
			const response = tab.hold("/signup");
			tab.fill(A);
			tab.start("form");
			await response.answered();
			tab.fill(B);
			response.arrive();
			await tab.settle();
			expect(tab.waiting()).toBe(false);
			expect([tab.notice(), tab.error()]).toEqual([null, null]);
			expect(tab.visited).toEqual([]);
			expect(browser.session()).toBeUndefined();
			await tab.submit(B);
			expect(tab.waiting()).toBe(true);
		},
	);

	it.each(["success", "failure"])(
		"of a resend (%s) has no effect",
		async (outcome) => {
			const env = setup();
			await openBrowser(env.app).post("/signup", A);
			const tab = await openTab(openBrowser(env.app), "sign-in");
			await tab.submit(A);
			if (outcome === "failure") {
				env.runtime.email = null;
			}
			const response = tab.hold("/email/verify/request");
			tab.start("resend");
			await response.answered();
			tab.fill(B);
			response.arrive();
			await tab.settle();
			expect([tab.notice(), tab.error()]).toEqual([null, null]);
			expect(tab.visited).toEqual([]);
		},
	);

	it("of a refused sign-in has no effect", async () => {
		const env = setup();
		const tab = await openTab(openBrowser(env.app), "sign-in");
		const response = tab.hold("/signin");
		tab.fill(A);
		tab.start("form");
		await response.answered();
		tab.fill(B);
		response.arrive();
		await tab.settle();
		expect([tab.notice(), tab.error()]).toEqual([null, null]);
	});

	it.each(["/signin", "/signup"] as const)(
		"of %s that started a session says whose it is and stays",
		async (path) => {
			const env = setup();
			env.runtime.settings = {
				...env.runtime.settings,
				requireEmailVerification: false,
			};
			if (path === "/signin") {
				await openBrowser(env.app).post("/signup", A);
			}
			const browser = openBrowser(env.app);
			const tab = await openTab(
				browser,
				path === "/signin" ? "sign-in" : "sign-up",
			);
			const response = tab.hold(path);
			tab.fill(A);
			tab.start("form");
			await response.answered();
			tab.fill(B);
			response.arrive();
			await tab.settle();
			expect(tab.visited).toEqual([]);
			expect(tab.notice()).toContain(`signed in as ${A.email}`);
			expect(await browser.user()).toBe(A.email);
		},
	);
});

describe("a sign-in with keepSession", () => {
	/** A verified A and B, and a browser that is signed in as B. */
	async function signedInAsB() {
		const env = setup();
		const attempts: string[] = [];
		const hits: string[] = [];
		const browser = openBrowser(env.app);
		// With the cached user on, every other POST deletes its cookie.
		env.runtime.settings = {
			...env.runtime.settings,
			sessionCookieCacheMaxAge: 300,
		};
		await signInElsewhere(env, openBrowser(env.app), A);
		await signInElsewhere(env, browser, B);
		expect(browser.cookies()).toHaveProperty("ploy_session_data");
		env.runtime.onSignInAttempt = ({ result }) => attempts.push(result);
		env.runtime.settings = { ...env.runtime.settings, signInRecords: true };
		const { rateLimiter } = env.runtime;
		env.runtime.rateLimiter = {
			hit: async (key, ...rest) => {
				hits.push(key.split(":")[2]);
				return await rateLimiter.hit(key, ...rest);
			},
		};
		const signIn = async (body: object) => {
			attempts.length = 0;
			hits.length = 0;
			return await browser.post("/signin", body);
		};
		return { ...env, attempts, hits, browser, signIn };
	}

	it("answers by the live session alone, whatever address and password come with it", async () => {
		const { attempts, hits, browser, db, runtime, signIn } =
			await signedInAsB();
		// A refresh is due, which `/me` would answer with a new cookie.
		browser.forget("ploy_session_fresh");
		const cookies = browser.cookies();
		const queries: string[] = [];
		const { query, execute } = runtime.store;
		runtime.store.query = async <T>(sql: string, params?: unknown[]) => {
			queries.push(sql);
			return await query<T>(sql, params);
		};
		runtime.store.execute = async (sql, params) => {
			queries.push(sql);
			await execute(sql, params);
		};
		const answers = [];
		for (const body of [
			A,
			{ ...A, password: "wrong password" },
			{ ...A, email: "nobody@example.com" },
			{ email: "not an address" },
			{},
		]) {
			queries.length = 0;
			const response = await signIn({ ...body, keepSession: true });
			expect(response.headers.getSetCookie()).toEqual([]);
			expect(attempts).toEqual([]);
			expect(hits).toEqual(["sessionPerIp"]);
			answers.push([response.status, await response.json(), [...queries]]);
		}
		// The same answer after the same queries: nothing tells A from nobody.
		expect(answers[0]).toMatchObject([
			409,
			{ code: "already_signed_in" },
			[
				expect.stringContaining("ploy_sessions"),
				expect.stringContaining("ploy_sessions"),
			],
		]);
		for (const answer of answers) {
			expect(answer).toEqual(answers[0]);
		}
		expect(JSON.stringify(answers[0][1])).toContain(B.email);
		expect(browser.cookies()).toEqual(cookies);
		expect(db.prepare("SELECT COUNT(*) AS n FROM ploy_sessions").get()).toEqual(
			{ n: 2 },
		);
		const own = await signIn({ ...B, keepSession: true });
		expect(own.status).toBe(409);
		expect(await own.json()).toMatchObject({
			code: "already_signed_in",
			error: expect.stringContaining("already signed in") as string,
		});
	});

	it.each(["expired", "revoked", "none"])(
		"is an ordinary sign-in when the session is: %s",
		async (state) => {
			const { attempts, browser, db, signIn } = await signedInAsB();
			if (state === "expired") {
				db.exec("UPDATE ploy_sessions SET expires_at = '2020-01-01T00:00:00Z'");
			} else if (state === "revoked") {
				db.exec("UPDATE ploy_sessions SET revoked = 1");
			} else {
				browser.forget(SESSION_COOKIE);
			}
			const wrong = { ...A, password: "wrong password", keepSession: true };
			const unknown = { ...wrong, email: "nobody@example.com" };
			const refused = await signIn(wrong);
			expect(refused.status).toBe(401);
			expect(attempts).toEqual(["wrong_password"]);
			const alike = await signIn(unknown);
			expect(alike.status).toBe(401);
			expect(await alike.json()).toEqual(await refused.json());
			expect((await signIn({ ...A, keepSession: true })).status).toBe(200);
			expect(attempts).toEqual(["success"]);
			expect(await browser.user()).toBe(A.email);
		},
	);

	it.each([{}, { keepSession: false }, { keepSession: "true" }])(
		"is off with %j: the new session replaces the one before",
		async (field) => {
			const { browser, hits, signIn } = await signedInAsB();
			expect((await signIn({ ...A, ...field })).status).toBe(200);
			// Then the sign-in record, which a kept session does not write.
			expect(hits.slice(0, 3)).toEqual([
				"credentialPerIp",
				"signinPerEmail",
				"signInRecord",
			]);
			expect(await browser.user()).toBe(A.email);
		},
	);
});

it("goes on at once after a sign-up that needs no verification", async () => {
	const env = setup();
	env.runtime.settings = {
		...env.runtime.settings,
		requireEmailVerification: false,
	};
	const tab = await openTab(openBrowser(env.app));
	await tab.submit(A);
	expect(tab.waiting()).toBe(false);
	expect(tab.visited).toEqual([DESTINATION]);
});
