import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import {
	cspAllowsWebAnalytics,
	isWebAnalyticsSiteToken,
	WEB_ANALYTICS_SCRIPT,
	webAnalyticsSnippet,
} from "./web-analytics.js";

const SITE = `wa_${"a".repeat(32)}`;
const ORIGIN = "https://shop.example.test";

describe("cspAllowsWebAnalytics", () => {
	it.each([
		[[], true],
		[["default-src 'self'"], true],
		[["script-src 'self' 'nonce-abc'; connect-src 'self'"], true],
		[["script-src https:; connect-src *"], true],
		[[`script-src ${ORIGIN}; connect-src ${ORIGIN}/`], true],
		[["img-src *"], true],
		[["script-src 'nonce-abc'"], false],
		[["script-src 'self' 'strict-dynamic' 'nonce-abc'"], false],
		[["script-src 'sha256-abc'"], false],
		[["default-src 'none'"], false],
		[["script-src 'self'; connect-src https://api.example.test"], false],
		[["script-src-elem 'none'; script-src 'self'"], false],
		[["default-src 'self'", "script-src 'none'"], false],
		[["default-src 'self', connect-src 'none'"], false],
		[["script-src *.example.test"], false],
	])("%j allows injection: %s", (policies, expected) => {
		expect(cspAllowsWebAnalytics(policies, ORIGIN)).toBe(expected);
	});
});

describe("snippet", () => {
	it("only renders valid site tokens", () => {
		expect(isWebAnalyticsSiteToken(SITE)).toBe(true);
		expect(webAnalyticsSnippet(SITE)).toBe(
			`<script defer src="/_ploy/insights/script.js" data-ploy-site="${SITE}"></script>`,
		);
		expect(() => webAnalyticsSnippet('wa_"><script>')).toThrow();
	});
});

interface Listener {
	type: string;
	fn: (event: { persisted?: boolean; detail?: unknown }) => void;
}

function browser(
	options: {
		path?: string;
		referrer?: string;
		visibility?: string;
		prerendering?: boolean;
		navigator?: Record<string, unknown>;
		status?: number[];
		site?: string | null;
	} = {},
) {
	const sent: { url: string; body: Record<string, unknown> }[] = [];
	const statuses = [...(options.status ?? [])];
	const windowListeners: Listener[] = [];
	const documentListeners: Listener[] = [];
	const timers: (() => void)[] = [];
	let uuid = 0;
	const location = {
		pathname: options.path ?? "/",
		hostname: "shop.example.test",
		protocol: "https:",
	};
	const document = {
		currentScript:
			options.site === null
				? null
				: {
						getAttribute: (name: string) =>
							name === "data-ploy-site" ? (options.site ?? SITE) : null,
					},
		querySelector: () => null,
		referrer: options.referrer ?? "",
		visibilityState: options.visibility ?? "visible",
		prerendering: options.prerendering ?? false,
		addEventListener: (type: string, fn: () => void) =>
			documentListeners.push({ type, fn }),
		removeEventListener: (type: string, fn: () => void) => {
			const index = documentListeners.findIndex(
				(listener) => listener.type === type && listener.fn === fn,
			);
			if (index !== -1) {
				documentListeners.splice(index, 1);
			}
		},
	};
	const history: Record<string, unknown> = {
		pushState(_state: unknown, _title: string, url: string) {
			location.pathname = new URL(url, "https://shop.example.test").pathname;
		},
		replaceState(_state: unknown, _title: string, url: string) {
			location.pathname = new URL(url, "https://shop.example.test").pathname;
		},
	};
	const fetch = vi.fn((url: string, init: Record<string, unknown>) => {
		sent.push({
			url,
			body: JSON.parse(init.body as string) as Record<string, unknown>,
		});
		const status = statuses.shift() ?? 204;
		return status === 0
			? Promise.reject(new Error("offline"))
			: Promise.resolve({ status });
	});
	const win = {
		document,
		location,
		history,
		navigator: options.navigator ?? {},
		crypto: {
			randomUUID: () =>
				`00000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
		},
		fetch,
		setTimeout: (fn: () => void) => {
			timers.push(fn);
			return timers.length;
		},
		addEventListener: (type: string, fn: Listener["fn"]) =>
			windowListeners.push({ type, fn }),
		URL,
	} as Record<string, unknown>;
	const run = () => {
		// Exactly what /_ploy/insights/script.js serves.
		runInNewContext(WEB_ANALYTICS_SCRIPT, { window: win, Event });
	};
	const flush = async () => {
		for (let i = 0; i < 10; i++) {
			await Promise.resolve();
			while (timers.length > 0) {
				timers.shift()!();
				await Promise.resolve();
			}
		}
	};
	const emit = (
		type: string,
		event: { persisted?: boolean; detail?: unknown } = {},
	) => {
		for (const listener of windowListeners.filter((l) => l.type === type)) {
			listener.fn(event);
		}
	};
	const emitDocument = (type: string) => {
		for (const listener of documentListeners.filter((l) => l.type === type)) {
			listener.fn({});
		}
	};
	return {
		win,
		document,
		history,
		location,
		sent,
		fetch,
		run,
		flush,
		emit,
		emitDocument,
	};
}

describe("tracker", () => {
	it("sends one pageview with the pathname and an external referrer host", async () => {
		const page = browser({
			path: "/pricing",
			referrer: "https://news.example.org/story?id=1",
		});
		page.run();
		await page.flush();
		expect(page.sent).toEqual([
			{
				url: "/_ploy/insights/event",
				body: {
					v: 1,
					site: SITE,
					id: "00000000-0000-4000-8000-000000000001",
					path: "/pricing",
					ref: "news.example.org",
					nav: "load",
				},
			},
		]);
		const init = page.fetch.mock.calls[0][1];
		expect(init).toMatchObject({
			method: "POST",
			keepalive: true,
			credentials: "omit",
		});
	});

	it("omits same-site referrers and never reads storage or cookies", async () => {
		const page = browser({ referrer: "https://shop.example.test/cart" });
		page.run();
		await page.flush();
		expect(page.sent[0].body.ref).toBeUndefined();
		expect(page.win).not.toHaveProperty("localStorage");
	});

	it("installs once even when the tag is present twice", async () => {
		const page = browser();
		page.run();
		page.run();
		await page.flush();
		expect(page.sent).toHaveLength(1);
	});

	it.each([
		["webdriver", { webdriver: true }],
		["Global Privacy Control", { globalPrivacyControl: true }],
		["Do Not Track", { doNotTrack: "1" }],
	])("sends nothing with %s", async (_name, navigator) => {
		const page = browser({ navigator });
		page.run();
		await page.flush();
		expect(page.sent).toHaveLength(0);
	});

	it("ignores tags without a valid site token", async () => {
		const page = browser({ site: "wa_short" });
		page.run();
		await page.flush();
		expect(page.sent).toHaveLength(0);
	});

	it("waits until a prerendered page is shown", async () => {
		const page = browser({ prerendering: true, visibility: "hidden" });
		page.run();
		await page.flush();
		expect(page.sent).toHaveLength(0);
		page.document.prerendering = false;
		page.document.visibilityState = "visible";
		page.emitDocument("prerenderingchange");
		page.emitDocument("visibilitychange");
		await page.flush();
		expect(page.sent).toHaveLength(1);
		expect(page.sent[0].body.nav).toBe("load");
	});

	it("never counts a background page that is never shown", async () => {
		const page = browser({ visibility: "hidden" });
		page.run();
		await page.flush();
		expect(page.sent).toHaveLength(0);
	});

	it("tracks SPA navigations once per pathname change", async () => {
		const page = browser({ path: "/" });
		page.run();
		await page.flush();
		const push = page.history.pushState as (...args: unknown[]) => void;
		const replace = page.history.replaceState as (...args: unknown[]) => void;
		push({}, "", "/docs");
		replace({}, "", "/docs?tab=2");
		push({}, "", "/docs#install");
		await page.flush();
		replace({}, "", "/login");
		await page.flush();
		page.location.pathname = "/docs";
		page.emit("popstate");
		await page.flush();
		expect(page.sent.map((s) => [s.body.path, s.body.nav])).toEqual([
			["/", "load"],
			["/docs", "spa"],
			["/login", "spa"],
			["/docs", "spa"],
		]);
		expect(page.sent.every((s) => !("ref" in s.body) || !s.body.ref)).toBe(
			true,
		);
	});

	it("counts a back/forward cache restore once", async () => {
		const page = browser({ path: "/a" });
		page.run();
		await page.flush();
		page.emit("pageshow", { persisted: false });
		page.emit("pageshow", { persisted: true });
		page.emit("popstate");
		await page.flush();
		expect(page.sent.map((s) => s.body.nav)).toEqual(["load", "bfcache"]);
	});

	it("retries failed deliveries with the same event id", async () => {
		const page = browser({ status: [503, 0, 204] });
		page.run();
		await page.flush();
		expect(page.sent).toHaveLength(3);
		expect(new Set(page.sent.map((s) => s.body.id)).size).toBe(1);
	});

	it("does not retry accepted or rejected deliveries", async () => {
		const page = browser({ status: [400] });
		page.run();
		await page.flush();
		expect(page.sent).toHaveLength(1);
	});
});

describe("explicit Web/Product context bridge", () => {
	const contextId = "10000000-0000-4000-8000-000000000001";
	it("links only the current pageview after explicit SDK consent without another pageview", async () => {
		const page = browser();
		page.run();
		await page.flush();
		const id = page.sent[0].body.id;
		page.emit("ploy:analytics-context", { detail: { id: contextId } });
		await page.flush();
		expect(page.sent[1].body).toEqual({
			v: 1,
			site: SITE,
			id,
			path: "/",
			nav: "context",
			contextId,
		});
		(
			page.history.pushState as (
				state: unknown,
				title: string,
				url: string,
			) => void
		)(null, "", "/checkout");
		await page.flush();
		expect(page.sent[2].body).toMatchObject({ nav: "spa", contextId });
		expect(page.sent[2].body.id).not.toBe(id);
		page.emit("ploy:analytics-context", { detail: { id: null } });
		(
			page.history.pushState as (
				state: unknown,
				title: string,
				url: string,
			) => void
		)(null, "", "/logout");
		await page.flush();
		expect(page.sent[3].body).not.toHaveProperty("contextId");
	});
	it("discovers an already consented SDK context when the tracker loads later", async () => {
		const page = browser();
		page.win.dispatchEvent = (event: Event) => {
			if (event.type === "ploy:analytics-context-request") {
				page.emit("ploy:analytics-context", { detail: { id: contextId } });
			}
			return true;
		};
		page.run();
		await page.flush();
		expect(page.sent).toHaveLength(1);
		expect(page.sent[0].body).toMatchObject({ nav: "load", contextId });
	});
	it("never transmits malformed identifiers, user traits or extra event fields", async () => {
		const page = browser();
		page.run();
		await page.flush();
		page.emit("ploy:analytics-context", {
			detail: {
				id: "person@example.invalid",
				email: "private@example.invalid",
			},
		});
		await page.flush();
		expect(page.sent).toHaveLength(1);
		page.emit("ploy:analytics-context", {
			detail: {
				id: contextId,
				email: "private@example.invalid",
				distinctId: "private-user",
			},
		});
		await page.flush();
		expect(JSON.stringify(page.sent)).not.toContain("private");
	});
	it("stops linking and counting on a later GPC change", async () => {
		const privacy: Record<string, unknown> = {};
		const page = browser({ navigator: privacy });
		page.run();
		await page.flush();
		privacy.globalPrivacyControl = true;
		page.emit("ploy:analytics-context", { detail: { id: contextId } });
		(
			page.history.pushState as (
				state: unknown,
				title: string,
				url: string,
			) => void
		)(null, "", "/private");
		await page.flush();
		expect(page.sent).toHaveLength(1);
	});
});

it("cancels a queued correlation retry when consented context is revoked", async () => {
	const page = browser({ status: [204, 503] });
	page.run();
	await page.flush();
	page.emit("ploy:analytics-context", {
		detail: { id: "10000000-0000-4000-8000-000000000001" },
	});
	page.emit("ploy:analytics-context", { detail: { id: null } });
	await page.flush();
	expect(page.sent).toHaveLength(2);
	expect(page.sent[1].body.nav).toBe("context");
});

it("waits for pageview persistence before linking a context granted during initial delivery", async () => {
	const page = browser();
	let acknowledge: ((value: { status: number }) => void) | undefined;
	page.fetch.mockImplementationOnce((url, init) => {
		page.sent.push({
			url,
			body: JSON.parse(String(init.body)) as Record<string, unknown>,
		});
		return new Promise<{ status: number }>((resolve) => {
			acknowledge = resolve;
		});
	});
	page.run();
	page.emit("ploy:analytics-context", {
		detail: { id: "10000000-0000-4000-8000-000000000001" },
	});
	expect(page.sent).toHaveLength(1);
	acknowledge?.({ status: 204 });
	await page.flush();
	expect(page.sent).toHaveLength(2);
	expect(page.sent[1].body).toMatchObject({
		nav: "context",
		id: page.sent[0].body.id,
	});
});
it("does not link a pending pageview if context was revoked before its acknowledgement", async () => {
	const page = browser();
	let acknowledge: ((value: { status: number }) => void) | undefined;
	page.fetch.mockImplementationOnce((url, init) => {
		page.sent.push({
			url,
			body: JSON.parse(String(init.body)) as Record<string, unknown>,
		});
		return new Promise<{ status: number }>((resolve) => {
			acknowledge = resolve;
		});
	});
	page.run();
	page.emit("ploy:analytics-context", {
		detail: { id: "10000000-0000-4000-8000-000000000001" },
	});
	page.emit("ploy:analytics-context", { detail: { id: null } });
	acknowledge?.({ status: 204 });
	await page.flush();
	expect(page.sent).toHaveLength(1);
});
