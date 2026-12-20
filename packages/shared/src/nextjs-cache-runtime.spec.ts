import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import { NEXTJS_CACHE_RUNTIME_CODE } from "./nextjs-cache-runtime.js";

interface Fetcher {
	fetch: (request: Request) => Promise<Response>;
}

interface NextjsCacheFacade {
	get: (key: string, cacheType?: string) => Promise<unknown>;
	set: (
		key: string,
		value: unknown,
		options?: { cacheType?: string; revalidate?: number | false },
	) => Promise<boolean>;
	delete: (key: string, cacheType?: string) => Promise<boolean>;
	read: (
		key: string,
		cacheType?: string,
	) => Promise<{ entry: unknown; staleBefore: number } | null>;
	tags: {
		get: (tags: string[]) => Promise<Record<string, unknown> | null>;
		read: (
			tags: string[],
		) => Promise<{ tags: Record<string, unknown>; staleBefore: number } | null>;
		revalidate: (
			tags: (string | { tag: string; stale?: number; expire?: number })[],
		) => Promise<boolean>;
		write: (
			tags: string[],
		) => Promise<{ ok: boolean; degraded?: string; reason?: string }>;
	};
	lock: (url: string) => Promise<boolean>;
	unlock: (url: string) => Promise<boolean>;
	revalidate: (
		path: string,
		headers?: Record<string, string>,
	) => Promise<Response | null>;
}

const warn = vi.fn();
const errorLog = vi.fn();
const initialize = runInNewContext(
	`${NEXTJS_CACHE_RUNTIME_CODE.replaceAll("export function ", "function ")}\ninitializeNextjsCache;`,
	{
		AbortController,
		Headers,
		JSON,
		Promise,
		Request,
		Response,
		URL,
		clearTimeout,
		console: { warn },
		setTimeout,
	},
) as (
	cache: Fetcher | undefined,
	endpoint: string,
	self: Fetcher | undefined,
	options?: { timeouts?: Record<string, number> },
) => NextjsCacheFacade;

const ENDPOINT =
	"http://broker/runtime/org/project/deployment/nextjs-cache/project/isr/";

function jsonService(answer: (action: string, body: unknown) => unknown) {
	const calls: { url: string; body: unknown }[] = [];
	const service = {
		fetch: vi.fn(async (request: Request) => {
			const body: unknown = await request.json();
			calls.push({ url: request.url, body });
			return Response.json(answer(request.url.slice(ENDPOINT.length), body));
		}),
	};
	return { service, calls };
}

describe("initializeNextjsCache", () => {
	it("calls the pinned endpoint and round-trips JSON values", async () => {
		const stored = new Map<string, string>();
		const { service, calls } = jsonService((action, body) => {
			const { key, value } = body as { key: string; value?: string };
			if (action === "set") {
				stored.set(key, value!);
				return { success: true, stored: true };
			}
			return { success: true, value: stored.get(key) ?? null };
		});
		const cache = initialize(service, ENDPOINT, undefined);
		expect(await cache.set("/a", { html: "<p>" }, { revalidate: 60 })).toBe(
			true,
		);
		expect(await cache.get("/a")).toEqual({ html: "<p>" });
		expect(await cache.get("/missing")).toBeNull();
		expect(calls[0]).toEqual({
			url: `${ENDPOINT}set`,
			body: {
				key: "/a",
				cacheType: "cache",
				value: '{"html":"<p>"}',
				revalidate: 60,
			},
		});
	});

	it("passes the stale marker through and counts a project-stale degrade as revalidated", async () => {
		const { service } = jsonService((action) => {
			if (action === "get") {
				return {
					success: true,
					value: '{"value":1,"lastModified":10}',
					staleBefore: 20,
				};
			}
			if (action === "tags/get") {
				return { success: true, tags: { a: null }, staleBefore: 20 };
			}
			return {
				success: true,
				stored: false,
				degraded: "project-stale",
				reason: "tag_count",
			};
		});
		const cache = initialize(service, ENDPOINT, undefined);
		expect(await cache.read("/a")).toEqual({
			entry: { value: 1, lastModified: 10 },
			staleBefore: 20,
		});
		expect(await cache.get("/a")).toEqual({ value: 1, lastModified: 10 });
		expect(await cache.tags.read(["a"])).toEqual({
			tags: { a: null },
			staleBefore: 20,
		});
		expect(await cache.tags.revalidate(["a"])).toBe(true);
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining("write degraded to project-stale (tag_count)"),
		);

		const { service: miss } = jsonService(() => ({
			success: true,
			value: null,
		}));
		expect(await initialize(miss, ENDPOINT, undefined).read("/b")).toEqual({
			entry: null,
			staleBefore: 0,
		});
	});

	it("is frozen, so customer code cannot swap its methods", () => {
		const cache = initialize(undefined, ENDPOINT, undefined);
		expect(Object.isFrozen(cache)).toBe(true);
		expect(Object.isFrozen(cache.tags)).toBe(true);
	});

	it("reads errors, non-JSON answers and rejections as a miss or no-op", async () => {
		const failing = {
			fetch: vi.fn(async () => {
				throw new Error("broker down");
			}),
		};
		const cache = initialize(failing, ENDPOINT, undefined);
		expect(await cache.get("/a")).toBeNull();
		expect(await cache.read("/a")).toBeNull();
		expect(await cache.set("/a", "x")).toBe(false);
		expect(await cache.delete("/a")).toBe(false);
		expect(await cache.tags.get(["a"])).toBeNull();
		expect(await cache.tags.read(["a"])).toBeNull();
		expect(await cache.tags.revalidate(["a"])).toBe(false);
		expect(await cache.lock("/a")).toBe(false);

		const html = initialize(
			{ fetch: async () => new Response("<html>oops</html>", { status: 502 }) },
			ENDPOINT,
			undefined,
		);
		expect(await html.get("/a")).toBeNull();
		expect(await html.set("/a", "x")).toBe(false);

		const { service } = jsonService(() => ({
			success: true,
			stored: false,
			reason: "quota",
		}));
		expect(await initialize(service, ENDPOINT, undefined).set("/a", "x")).toBe(
			false,
		);
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining("write not stored (quota)"),
		);
	});

	it("times out a slow call and treats it as a miss", async () => {
		const hanging = {
			fetch: vi.fn(
				(request: Request) =>
					new Promise<Response>((_, reject) => {
						request.signal.addEventListener("abort", () =>
							reject(new Error("aborted")),
						);
					}),
			),
		};
		const cache = initialize(hanging, ENDPOINT, undefined, {
			timeouts: { read: 20, write: 20, revalidate: 20 },
		});
		const started = Date.now();
		expect(await cache.get("/a")).toBeNull();
		expect(await cache.set("/a", "x")).toBe(false);
		expect(await cache.tags.get(["a"])).toBeNull();
		expect(await cache.lock("/a")).toBe(false);
		expect(Date.now() - started).toBeLessThan(1000);
		const signal = hanging.fetch.mock.calls[0][0].signal;
		expect(signal.aborted).toBe(true);
	});

	it("never throws for unserializable values or bad arguments", async () => {
		const { service } = jsonService(() => ({ success: true, stored: true }));
		const cache = initialize(service, ENDPOINT, undefined);
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		expect(await cache.set("/a", circular)).toBe(false);
		expect(await cache.set("/a", undefined)).toBe(false);
		expect(await cache.tags.get("a" as unknown as string[])).toBeNull();
		expect(await cache.tags.revalidate([])).toBe(false);
		expect(service.fetch).not.toHaveBeenCalled();
	});

	it("releases only the locks it took, with the owner token it keeps", async () => {
		const { service, calls } = jsonService((action, body) => {
			const { url } = body as { url: string };
			if (action === "lock") {
				return url === "/busy"
					? { success: true, acquired: false }
					: { success: true, acquired: true, token: `token-${url}` };
			}
			return { success: true, released: true };
		});
		const cache = initialize(service, ENDPOINT, undefined);
		// Not part of the facade's public shape.
		expect(Object.keys(cache)).not.toContain("unlock");
		expect(await cache.unlock("/a")).toBe(false);
		expect(await cache.lock("/busy")).toBe(false);
		expect(await cache.unlock("/busy")).toBe(false);
		expect(calls).toHaveLength(1);

		expect(await cache.lock("/a")).toBe(true);
		expect(await cache.unlock("/a")).toBe(true);
		expect(calls.at(-1)).toEqual({
			url: `${ENDPOINT}unlock`,
			body: { url: "/a", token: "token-/a" },
		});
		// The token is used once.
		expect(await cache.unlock("/a")).toBe(false);
		expect(calls).toHaveLength(3);

		const failing = initialize(
			{
				fetch: vi.fn(async (request: Request) => {
					if (request.url.endsWith("unlock")) {
						throw new Error("broker down");
					}
					return Response.json({ success: true, acquired: true, token: "t" });
				}),
			},
			ENDPOINT,
			undefined,
		);
		expect(await failing.lock("/a")).toBe(true);
		expect(await failing.unlock("/a")).toBe(false);
	});

	it("revalidates only through the self binding, with HEAD and the caller's path", async () => {
		const self = {
			fetch: vi.fn(
				async (_request: Request) =>
					new Response(null, {
						headers: { "x-nextjs-cache": "REVALIDATED" },
					}),
			),
		};
		const cache = initialize(undefined, ENDPOINT, self);
		const response = await cache.revalidate("/pricing?x=1", {
			"x-prerender-revalidate": "preview-id",
		});
		expect(response?.headers.get("x-nextjs-cache")).toBe("REVALIDATED");
		const request = self.fetch.mock.calls[0][0];
		expect(request.method).toBe("HEAD");
		expect(new URL(request.url).pathname).toBe("/pricing");
		expect(new URL(request.url).search).toBe("?x=1");
		expect(request.headers.get("x-prerender-revalidate")).toBe("preview-id");

		// Absolute or protocol-relative targets are refused.
		expect(await cache.revalidate("https://evil.example/")).toBeNull();
		expect(await cache.revalidate("//evil.example/")).toBeNull();
		expect(self.fetch).toHaveBeenCalledTimes(1);

		const failing = initialize(undefined, ENDPOINT, {
			fetch: async () => {
				throw new Error("loop");
			},
		});
		expect(await failing.revalidate("/pricing")).toBeNull();
		expect(
			await initialize(undefined, ENDPOINT, undefined).revalidate("/"),
		).toBeNull();
	});
});

interface Observer {
	state: { bypass: boolean; lastModified?: number };
	observe: (event: { kind: string; lastModified?: number }) => void;
}

const runtime = runInNewContext(
	`${NEXTJS_CACHE_RUNTIME_CODE.replaceAll("export function ", "function ")}
({ initializeNextjsCache, createNextjsCacheObserver, createWorkerSelfReference, applyNextjsCacheHeaders, settleNextjsCacheRevalidations });`,
	{
		AbortController,
		Headers,
		JSON,
		Math,
		Number,
		Promise,
		Request,
		Response,
		String,
		URL,
		clearTimeout,
		console: { warn, error: errorLog },
		setTimeout,
	},
) as {
	initializeNextjsCache: (
		cache: Fetcher | undefined,
		endpoint: string,
		self: Fetcher | undefined,
		options?: { observe?: Observer["observe"] },
	) => NextjsCacheFacade & { report: Observer["observe"] };
	createNextjsCacheObserver: () => Observer;
	createWorkerSelfReference: (facade: NextjsCacheFacade) => {
		fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response>;
	};
	applyNextjsCacheHeaders: (
		response: Response,
		request: Request,
		observer: Observer,
	) => Response;
	settleNextjsCacheRevalidations: (
		response: Response,
		observer: Observer,
	) => Promise<Response>;
};

describe("ISR request observation", () => {
	it("records failures and rejections, and keeps report off the facade's keys", async () => {
		const observer = runtime.createNextjsCacheObserver();
		const { service } = jsonService((action) =>
			action === "set"
				? { success: true, stored: false, reason: "quota" }
				: { success: true, value: null },
		);
		const cache = runtime.initializeNextjsCache(service, ENDPOINT, undefined, {
			observe: observer.observe,
		});
		expect(Object.keys(cache).sort()).toEqual([
			"delete",
			"get",
			"lock",
			"read",
			"revalidate",
			"set",
			"tags",
		]);
		expect(await cache.get("/a")).toBeNull();
		expect(observer.state.bypass).toBe(false);
		cache.report({ kind: "entry", lastModified: 1234 });
		expect(observer.state.lastModified).toBe(1234);
		expect(await cache.set("/a", "x")).toBe(false);
		expect(observer.state.bypass).toBe(true);

		const failed = runtime.createNextjsCacheObserver();
		const down = runtime.initializeNextjsCache(
			{
				fetch: async () => {
					throw new Error("broker down");
				},
			},
			ENDPOINT,
			undefined,
			{ observe: failed.observe },
		);
		expect(await down.get("/a")).toBeNull();
		expect(failed.state.bypass).toBe(true);
	});
});

describe("WORKER_SELF_REFERENCE", () => {
	function selfReference() {
		const revalidate = vi.fn(
			async () =>
				new Response(null, { headers: { "x-nextjs-cache": "REVALIDATED" } }),
		);
		const facade = { revalidate } as unknown as NextjsCacheFacade;
		return { revalidate, self: runtime.createWorkerSelfReference(facade) };
	}

	it("forwards only HEAD revalidations, to the pinned deployment", async () => {
		const { revalidate, self } = selfReference();
		const response = await self.fetch(
			"https://attacker.example/blog/post?x=1",
			{ method: "HEAD", headers: { "x-prerender-revalidate": "preview-id" } },
		);
		expect(response.headers.get("x-nextjs-cache")).toBe("REVALIDATED");
		const [path, headers] = revalidate.mock.calls[0] as unknown as [
			string,
			Headers,
		];
		expect(path).toBe("/blog/post?x=1");
		expect(headers.get("x-prerender-revalidate")).toBe("preview-id");
	});

	it.each([
		["GET", { "x-prerender-revalidate": "preview-id" }],
		["POST", { "x-prerender-revalidate": "preview-id" }],
		["HEAD", {}],
	])("refuses %s %j", async (method, headers) => {
		const { revalidate, self } = selfReference();
		const response = await self.fetch("https://example.com/blog", {
			method,
			headers,
		});
		expect(response.status).toBe(403);
		expect(revalidate).not.toHaveBeenCalled();
	});

	it("turns failures into a 500 response", async () => {
		const failing = runtime.createWorkerSelfReference({
			revalidate: async () => {
				throw new Error("loop");
			},
		} as unknown as NextjsCacheFacade);
		const headers = { "x-prerender-revalidate": "preview-id" };
		expect(
			(await failing.fetch("https://x/a", { method: "HEAD", headers })).status,
		).toBe(500);
		const empty = runtime.createWorkerSelfReference({
			revalidate: async () => null,
		} as unknown as NextjsCacheFacade);
		expect(
			(await empty.fetch("https://x/a", { method: "HEAD", headers })).status,
		).toBe(500);
		expect((await failing.fetch("not a url")).status).toBe(500);
	});
});

describe("applyNextjsCacheHeaders", () => {
	function apply(
		headers: Record<string, string>,
		request: Request = new Request("https://example.com/time"),
		state: Observer["state"] = { bypass: false },
	) {
		return runtime.applyNextjsCacheHeaders(
			new Response("body", { headers }),
			request,
			{ state, observe: () => undefined },
		);
	}

	it.each([
		[{ "x-opennext-cache": "HIT" }, "hit"],
		[{ "x-opennext-cache": "STALE" }, "stale"],
		[{ "x-nextjs-cache": "HIT" }, "hit"],
		[{ "x-nextjs-cache": "STALE" }, "stale"],
		[{ "x-nextjs-cache": "MISS" }, "miss"],
		[{ "x-nextjs-cache": "REVALIDATED" }, "miss"],
	])("maps %j to %s", async (headers, state) => {
		const response = apply(headers, undefined, {
			bypass: false,
			lastModified: Date.now() - 5_000,
		});
		expect(response.headers.get("x-ploy-cache")).toBe(state);
		expect(response.headers.get("age")).toEqual(
			state === "miss" ? null : expect.stringMatching(/^[45]$/),
		);
		expect(await response.text()).toBe("body");
	});

	it.each([
		["POST", {}],
		["GET", { cookie: "__prerender_bypass=1" }],
		["GET", { cookie: "__next_preview_data=1" }],
		["HEAD", { "x-prerender-revalidate": "preview-id" }],
	])("answers bypass for %s %j", (method, headers) => {
		const response = apply(
			{ "x-nextjs-cache": "HIT" },
			new Request("https://example.com/time", { method, headers }),
		);
		expect(response.headers.get("x-ploy-cache")).toBe("bypass");
		expect(response.headers.get("age")).toBeNull();
	});

	it("answers bypass after a cache failure or a rejected write", () => {
		const response = apply({ "x-nextjs-cache": "MISS" }, undefined, {
			bypass: true,
		});
		expect(response.headers.get("x-ploy-cache")).toBe("bypass");
	});

	it("drops an x-ploy-cache the app set itself", () => {
		expect(
			apply({ "x-ploy-cache": "hit" }).headers.get("x-ploy-cache"),
		).toBeNull();
		expect(
			apply({ "x-ploy-cache": "hit", "x-nextjs-cache": "MISS" }).headers.get(
				"x-ploy-cache",
			),
		).toBe("miss");
	});

	it("leaves responses the cache never saw untouched", () => {
		const original = new Response("asset");
		expect(
			runtime.applyNextjsCacheHeaders(
				original,
				new Request("https://example.com/logo.png"),
				{ state: { bypass: false }, observe: () => undefined },
			),
		).toBe(original);
	});
});

describe("ISR tag writes", () => {
	it.each([
		[
			"stored",
			() => Response.json({ success: true, stored: true }),
			{ ok: true },
		],
		[
			"degraded to project-stale",
			() =>
				Response.json({
					success: true,
					stored: false,
					degraded: "project-stale",
					reason: "tag_count",
				}),
			{ ok: true, degraded: "project-stale", reason: "tag_count" },
		],
		[
			"refused by an open circuit",
			() => Response.json({ success: false, error: "circuit_open" }),
			{ ok: false, reason: "circuit_open" },
		],
		[
			"not stored",
			() => Response.json({ success: true, stored: false, reason: "quota" }),
			{ ok: false, reason: "quota" },
		],
		[
			"unreachable",
			() => {
				throw new Error("broker down");
			},
			{ ok: false, reason: "broker unreachable or timed out" },
		],
	])("reports a tag write that was %s", async (_name, answer, outcome) => {
		const cache = runtime.initializeNextjsCache(
			{ fetch: vi.fn(async () => answer()) },
			ENDPOINT,
			undefined,
		);
		expect(await cache.tags.write(["prices"])).toEqual(outcome);
		expect(await cache.tags.revalidate(["prices"])).toBe(outcome.ok);
	});

	it("turns the response into a retryable 503 when a tag write of the request failed", async () => {
		errorLog.mockClear();
		const observer = runtime.createNextjsCacheObserver();
		const cache = runtime.initializeNextjsCache(
			{
				fetch: vi.fn(async () =>
					Response.json({ success: false, error: "disabled" }),
				),
			},
			ENDPOINT,
			undefined,
			{ observe: observer.observe },
		);
		const ok = new Response("ok");
		expect(await runtime.settleNextjsCacheRevalidations(ok, observer)).toBe(ok);

		void cache.tags.revalidate(["prices"]);
		const response = await runtime.settleNextjsCacheRevalidations(
			new Response("revalidated"),
			observer,
		);
		expect(response.status).toBe(503);
		expect(response.headers.get("retry-after")).toBe("1");
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.text()).toBe(
			"Cache revalidation failed (disabled). Nothing was invalidated; retry the request.\n",
		);
		expect(observer.state.bypass).toBe(true);
		expect(errorLog).toHaveBeenCalledWith(
			expect.stringContaining("did not take effect (disabled)"),
		);
	});

	it("keeps the response when every tag write took effect, degraded or not", async () => {
		const observer = runtime.createNextjsCacheObserver();
		const answers = [
			{ success: true, stored: true },
			{
				success: true,
				stored: false,
				degraded: "project-stale",
				reason: "ceiling",
			},
		];
		const cache = runtime.initializeNextjsCache(
			{ fetch: vi.fn(async () => Response.json(answers.shift())) },
			ENDPOINT,
			undefined,
			{ observe: observer.observe },
		);
		void cache.tags.revalidate(["a"]);
		void cache.tags.write(["b"]);
		const response = new Response("revalidated");
		expect(
			await runtime.settleNextjsCacheRevalidations(response, observer),
		).toBe(response);
	});
});
