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
	};
	lock: (url: string) => Promise<boolean>;
	revalidate: (
		path: string,
		headers?: Record<string, string>,
	) => Promise<Response | null>;
}

const warn = vi.fn();
const initialize = runInNewContext(
	`${NEXTJS_CACHE_RUNTIME_CODE.replace("export function initializeNextjsCache", "function initializeNextjsCache")}\ninitializeNextjsCache;`,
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
