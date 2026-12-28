import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import { NEXTJS_ISR_OVERRIDES_CODE } from "./nextjs-isr-overrides.js";

interface TagWriteOutcome {
	ok: boolean;
	degraded?: string;
	reason?: string;
}

interface Entry {
	value: unknown;
	lastModified: number;
}

interface Facade {
	get: (key: string, cacheType?: string) => Promise<Entry | null>;
	read?: (
		key: string,
		cacheType?: string,
	) => Promise<{ entry: Entry | null; staleBefore: number } | null>;
	set: (
		key: string,
		value: Entry,
		options: { cacheType?: string; revalidate?: number | false },
	) => Promise<boolean>;
	delete: (key: string, cacheType?: string) => Promise<boolean>;
	tags: {
		get: (tags: string[]) => Promise<Record<string, unknown> | null>;
		revalidate: (tags: unknown[]) => Promise<boolean>;
		write?: (tags: unknown[]) => Promise<TagWriteOutcome>;
	};
	lock: (url: string) => Promise<boolean>;
	unlock?: (url: string) => Promise<boolean>;
	revalidate: (
		path: string,
		headers?: Record<string, string>,
	) => Promise<Response | null>;
	report: (event: { kind: string; lastModified?: number }) => void;
}

interface Overrides {
	incrementalCache: {
		get: (key: string, cacheType?: string) => Promise<Entry | null>;
		set: (key: string, value: unknown, cacheType?: string) => Promise<void>;
		delete: (key: string) => Promise<void>;
	};
	tagCache: {
		mode: string;
		getLastRevalidated: (tags: string[]) => Promise<number>;
		hasBeenRevalidated: (
			tags: string[],
			lastModified?: number,
		) => Promise<boolean>;
		isStale: (tags: string[], lastModified?: number) => Promise<boolean>;
		writeTags: (tags: unknown[]) => Promise<void>;
	};
	queue: {
		send: (message: {
			MessageBody: { host: string; url: string };
			MessageDeduplicationId: string;
		}) => Promise<void>;
	};
}

const TAG_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function memoStore() {
	const caches = new Map<string, Map<string, unknown>>();
	return {
		requestCache: {
			getOrCreate(name: string) {
				let cache = caches.get(name);
				if (!cache) {
					cache = new Map();
					caches.set(name, cache);
				}
				return cache;
			},
		},
	};
}

function createFacade(overrides: Partial<Facade> = {}) {
	const reports: { kind: string; lastModified?: number }[] = [];
	const facade: Facade = {
		get: vi.fn(async () => null),
		set: vi.fn(async () => true),
		delete: vi.fn(async () => true),
		tags: {
			get: vi.fn(async (tags: string[]) =>
				Object.fromEntries(tags.map((tag) => [tag, null])),
			),
			revalidate: vi.fn(async () => true),
		},
		lock: vi.fn(async () => true),
		revalidate: vi.fn(
			async () =>
				new Response(null, { headers: { "x-nextjs-cache": "REVALIDATED" } }),
		),
		report: (event) => reports.push(event),
		...overrides,
	};
	return { facade, reports };
}

function load(options: {
	facade?: Facade;
	method?: string;
	seed?: (key: string, cacheType?: string) => Promise<Entry | null>;
	store?: ReturnType<typeof memoStore>;
	waitUntil?: (promise: Promise<unknown>) => void;
}) {
	const warn = vi.fn();
	const env: Record<string, unknown> = {};
	if (options.facade) {
		Object.defineProperty(env, "__PLOY_NEXT_CACHE", {
			value: options.facade,
			enumerable: false,
		});
	}
	const staticAssetsCache = {
		get: vi.fn(options.seed ?? (async () => null)),
	};
	const create = runInNewContext(
		`${NEXTJS_ISR_OVERRIDES_CODE.replace("export function createPloyIsrOverrides", "function createPloyIsrOverrides").replace("export class PloyIsrRevalidateError", "class PloyIsrRevalidateError")}\ncreatePloyIsrOverrides;`,
		{
			console: { warn },
			Date,
			Map,
			Set,
			Number,
			TextEncoder,
			JSON,
			Promise,
			process: { env: { NEXT_PREVIEW_MODE_ID: "preview-id" } },
			__openNextAls: { getStore: () => options.store },
		},
	) as (dependencies: unknown) => Overrides;
	const overrides = create({
		getCloudflareContext: () => ({
			env,
			ctx: { waitUntil: options.waitUntil ?? (() => undefined) },
			ployRequestMethod: "method" in options ? options.method : "GET",
		}),
		staticAssetsCache,
	});
	return { ...overrides, staticAssetsCache, warn };
}

describe("ISR incremental cache", () => {
	it("serves an entry from the facade and reports its age", async () => {
		const entry = { value: { type: "app", html: "cached" }, lastModified: 42 };
		const { facade, reports } = createFacade({ get: vi.fn(async () => entry) });
		const { incrementalCache, staticAssetsCache } = load({ facade });
		expect(await incrementalCache.get("/time", "cache")).toEqual(entry);
		expect(await incrementalCache.get("/time")).toEqual(entry);
		expect(facade.get).toHaveBeenCalledWith("/time", "cache");
		expect(staticAssetsCache.get).not.toHaveBeenCalled();
		expect(reports).toContainEqual({ kind: "entry", lastModified: 42 });
	});

	it.each(["POST", "PUT", undefined])(
		"never reads or writes pages for method %s",
		async (method) => {
			const { facade } = createFacade({
				get: vi.fn(async () => ({ value: "cached", lastModified: 1 })),
			});
			const { incrementalCache, staticAssetsCache } = load({ facade, method });
			expect(await incrementalCache.get("/time", "cache")).toBeNull();
			expect(await incrementalCache.get("/time")).toBeNull();
			await incrementalCache.set("/time", { type: "app" }, "cache");
			expect(facade.get).not.toHaveBeenCalled();
			expect(facade.set).not.toHaveBeenCalled();
			expect(staticAssetsCache.get).not.toHaveBeenCalled();
			expect(await incrementalCache.get("fetch-key", "fetch")).toEqual({
				value: "cached",
				lastModified: 1,
			});
		},
	);

	it("falls back to the build-time seed on a miss", async () => {
		const seed = {
			value: { type: "app", html: "seed", revalidate: 60 },
			lastModified: Date.now() - 1000,
		};
		const { facade, reports } = createFacade();
		const { incrementalCache, staticAssetsCache } = load({
			facade,
			seed: async () => seed,
		});
		expect(await incrementalCache.get("/time", "cache")).toEqual(seed);
		expect(staticAssetsCache.get).toHaveBeenCalledWith("/time", "cache");
		expect(reports).toContainEqual({
			kind: "entry",
			lastModified: seed.lastModified,
		});
		expect(await incrementalCache.get("/x", "composable")).toBeNull();
		expect(staticAssetsCache.get).toHaveBeenCalledTimes(1);
	});

	it("reports a seed older than the tag TTL as stale, or a miss without a time window", async () => {
		const old = Date.now() - TAG_TTL_MS - 60_000;
		const timed = { value: { type: "app", revalidate: 60 }, lastModified: old };
		const { incrementalCache } = load({
			facade: createFacade().facade,
			seed: async (key) =>
				key === "/timed"
					? timed
					: { value: { type: "app", revalidate: false }, lastModified: old },
		});
		const stale = await incrementalCache.get("/timed", "cache");
		expect(stale?.value).toEqual(timed.value);
		expect(Date.now() - (stale?.lastModified ?? 0)).toBeGreaterThan(60_000);
		expect(Date.now() - (stale?.lastModified ?? 0)).toBeLessThan(TAG_TTL_MS);
		expect(await incrementalCache.get("/on-demand", "cache")).toBeNull();
	});

	it("never serves an entry written before staleBefore as a fresh hit", async () => {
		const now = Date.now();
		const entries: Record<string, Entry> = {
			"/timed": {
				value: { type: "app", html: "old", revalidate: 60 },
				lastModified: now - 5_000,
			},
			"/on-demand": {
				value: { type: "app", html: "old", revalidate: false },
				lastModified: now - 5_000,
			},
			"/fresh": {
				value: { type: "app", html: "new", revalidate: 60 },
				lastModified: now - 500,
			},
			prices: {
				value: { kind: "FETCH", revalidate: 60 },
				lastModified: now - 5_000,
			},
		};
		const read = vi.fn(async (key: string) => ({
			entry: entries[key] ?? null,
			staleBefore: now - 1_000,
		}));
		const { facade, reports } = createFacade({ read });
		const { incrementalCache } = load({
			facade,
			seed: async () => ({
				value: { type: "app", html: "seed", revalidate: false },
				lastModified: now - 60_000,
			}),
		});

		// A page with a time window is served stale, and so regenerated.
		const stale = await incrementalCache.get("/timed", "cache");
		expect(stale?.value).toEqual(entries["/timed"].value);
		expect(Date.now() - (stale?.lastModified ?? 0)).toBeGreaterThan(60_000);
		expect(reports).toContainEqual({
			kind: "entry",
			lastModified: entries["/timed"].lastModified,
		});
		// On-demand pages, data entries and older seeds render or refetch now.
		expect(await incrementalCache.get("/on-demand", "cache")).toBeNull();
		expect(await incrementalCache.get("prices", "fetch")).toBeNull();
		expect(await incrementalCache.get("/seeded", "cache")).toBeNull();
		// Entries written after the marker are untouched.
		expect(await incrementalCache.get("/fresh", "cache")).toEqual(
			entries["/fresh"],
		);
		expect(facade.get).not.toHaveBeenCalled();
	});

	it("fails open when the facade or the seed throws", async () => {
		const { facade, reports } = createFacade({
			get: vi.fn(async () => {
				throw new Error("broker down");
			}),
		});
		const { incrementalCache } = load({
			facade,
			seed: async () => {
				throw new Error("assets down");
			},
		});
		expect(await incrementalCache.get("/time", "cache")).toBeNull();
		expect(reports).toContainEqual({ kind: "bypass" });
		await expect(
			incrementalCache.set("/time", { type: "app" }, "cache"),
		).resolves.toBeUndefined();
	});

	it("still serves seeds read-only without the facade", async () => {
		const seed = { value: { type: "app" }, lastModified: Date.now() };
		const { incrementalCache } = load({ seed: async () => seed });
		expect(await incrementalCache.get("/time", "cache")).toEqual(seed);
		await expect(
			incrementalCache.set("/time", { type: "app" }, "cache"),
		).resolves.toBeUndefined();
	});

	it("writes the entry with its revalidate window", async () => {
		const { facade } = createFacade();
		const { incrementalCache } = load({ facade });
		const before = Date.now();
		await incrementalCache.set(
			"/time",
			{ type: "app", html: "x", revalidate: 60 },
			"cache",
		);
		const [key, entry, options] = vi.mocked(facade.set).mock.calls[0];
		expect(key).toBe("/time");
		expect(entry.value).toEqual({ type: "app", html: "x", revalidate: 60 });
		expect(entry.lastModified).toBeGreaterThanOrEqual(before);
		expect(options).toEqual({ cacheType: "cache", revalidate: 60 });
		await incrementalCache.set(
			"f",
			{ kind: "FETCH", revalidate: false },
			"fetch",
		);
		expect(vi.mocked(facade.set).mock.calls[1][2]).toEqual({
			cacheType: "fetch",
			revalidate: false,
		});
		await incrementalCache.delete("/time");
		expect(facade.delete).toHaveBeenCalledWith("/time", "cache");
	});

	it("never sends an oversized entry and marks the page bypass", async () => {
		const { facade, reports } = createFacade();
		const { incrementalCache } = load({ facade });
		await incrementalCache.set(
			"/big",
			{ type: "app", html: "x".repeat(1024 * 1024) },
			"cache",
		);
		expect(facade.set).not.toHaveBeenCalled();
		expect(reports).toContainEqual({ kind: "bypass" });
		reports.length = 0;
		expect(await incrementalCache.get("/big", "cache")).toBeNull();
		expect(reports).toEqual([{ kind: "bypass" }]);
	});

	it("marks a page whose write was rejected as bypass until it is stored", async () => {
		const set = vi.fn(async () => false);
		const { facade, reports } = createFacade({ set });
		const { incrementalCache } = load({ facade });
		await incrementalCache.set("/quota", { type: "app" }, "cache");
		reports.length = 0;
		expect(await incrementalCache.get("/quota", "cache")).toBeNull();
		expect(reports).toEqual([{ kind: "bypass" }]);
		set.mockResolvedValue(true);
		await incrementalCache.set("/quota", { type: "app" }, "cache");
		reports.length = 0;
		await incrementalCache.get("/quota", "cache");
		expect(reports).toEqual([]);
	});
});

describe("ISR tag cache", () => {
	it("is a nextMode tag cache with one memoised read per request", async () => {
		const get = vi.fn(async () => ({
			prices: { revalidatedAt: 2_000 },
			other: null,
		}));
		const { facade } = createFacade({
			tags: { get, revalidate: vi.fn(async () => true) },
		});
		const { tagCache } = load({ facade, store: memoStore() });
		expect(tagCache.mode).toBe("nextMode");
		expect(await tagCache.hasBeenRevalidated(["prices", "other"], 1_000)).toBe(
			true,
		);
		expect(await tagCache.hasBeenRevalidated(["prices", "other"], 3_000)).toBe(
			false,
		);
		expect(await tagCache.getLastRevalidated(["prices", "other"])).toBe(2_000);
		expect(get).toHaveBeenCalledTimes(1);
		expect(await tagCache.hasBeenRevalidated([], 0)).toBe(false);
	});

	it("follows Next's expire and stale windows", async () => {
		const now = Date.now();
		const records = {
			expired: { revalidatedAt: now - 10, expire: now - 10 },
			future: {
				revalidatedAt: now - 10,
				stale: now - 10,
				expire: now + 60_000,
			},
		};
		const { facade } = createFacade({
			tags: {
				get: vi.fn(async (tags: string[]) =>
					Object.fromEntries(
						tags.map((tag) => [tag, records[tag as keyof typeof records]]),
					),
				),
				revalidate: vi.fn(async () => true),
			},
		});
		const { tagCache } = load({ facade });
		expect(await tagCache.hasBeenRevalidated(["expired"], now - 1_000)).toBe(
			true,
		);
		expect(await tagCache.hasBeenRevalidated(["expired"], now)).toBe(false);
		expect(await tagCache.hasBeenRevalidated(["future"], now - 1_000)).toBe(
			false,
		);
		expect(await tagCache.isStale(["future"], now - 1_000)).toBe(true);
		expect(await tagCache.isStale(["future"], now)).toBe(false);
		expect(await tagCache.isStale(["expired"], now - 1_000)).toBe(false);
	});

	it.each<[string, Partial<Facade["tags"]> | undefined, string]>([
		[
			"the broker is unreachable",
			{
				write: vi.fn(async () => ({
					ok: false,
					reason: "broker unreachable or timed out",
				})),
			},
			"broker unreachable or timed out",
		],
		[
			"the circuit breaker is open",
			{ write: vi.fn(async () => ({ ok: false, reason: "circuit_open" })) },
			"circuit_open",
		],
		[
			"the cache is switched off",
			{ write: vi.fn(async () => ({ ok: false, reason: "disabled" })) },
			"disabled",
		],
		[
			"the facade throws",
			{
				write: vi.fn(async () => {
					throw new Error("boom");
				}),
			},
			"boom",
		],
		[
			"an older facade answers false",
			{ revalidate: vi.fn(async () => false) },
			"not revalidated",
		],
		["there is no facade", undefined, "the cache is unavailable"],
	])(
		"writeTags throws PloyIsrRevalidateError when %s",
		async (_name, tags, reason) => {
			const base = createFacade().facade;
			const facade = tags
				? { ...base, tags: { ...base.tags, ...tags } }
				: undefined;
			const { tagCache } = load({ facade, store: memoStore() });
			const error = await tagCache.writeTags(["prices"]).then(
				() => undefined,
				(thrown: unknown) => thrown as Error & { reason?: string },
			);
			expect(error?.name).toBe("PloyIsrRevalidateError");
			expect(error?.reason).toBe(reason);
			expect(error?.message).toContain(reason);
		},
	);

	it("treats a degraded project-stale write as revalidated, and logs it", async () => {
		const write = vi.fn(async () => ({
			ok: true,
			degraded: "project-stale",
			reason: "tag_count",
		}));
		const base = createFacade().facade;
		const { tagCache, warn } = load({
			facade: { ...base, tags: { ...base.tags, write } },
			store: memoStore(),
		});
		await expect(tagCache.writeTags(["prices"])).resolves.toBeUndefined();
		expect(write).toHaveBeenCalledWith(["prices"]);
		expect(base.tags.revalidate).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining("marked stale instead (tag_count)"),
		);
	});

	it("treats unknown tags as revalidated so the page renders fresh", async () => {
		const { facade, reports } = createFacade({
			tags: {
				get: vi.fn(async () => null),
				revalidate: vi.fn(async () => true),
			},
		});
		const { tagCache } = load({ facade, store: memoStore() });
		expect(await tagCache.hasBeenRevalidated(["prices"], Date.now())).toBe(
			true,
		);
		expect(await tagCache.isStale(["prices"], 0)).toBe(false);
		expect(await tagCache.getLastRevalidated(["prices"])).toBeGreaterThan(0);
		expect(reports).toContainEqual({ kind: "bypass" });
		expect(facade.tags.get).toHaveBeenCalledTimes(1);
	});

	it("writes tags through the facade and forgets the request's memo", async () => {
		const get = vi
			.fn<(tags: string[]) => Promise<Record<string, unknown> | null>>()
			.mockResolvedValueOnce({ prices: null })
			.mockResolvedValueOnce({
				prices: { revalidatedAt: Date.now() + 60_000 },
			});
		const revalidate = vi.fn(async () => true);
		const { facade } = createFacade({ tags: { get, revalidate } });
		const { tagCache, warn } = load({ facade, store: memoStore() });
		expect(await tagCache.hasBeenRevalidated(["prices"], Date.now())).toBe(
			false,
		);
		const tags = [{ tag: "prices", expire: 0 }, "_N_T_/time"];
		await expect(tagCache.writeTags(tags)).resolves.toBeUndefined();
		expect(revalidate).toHaveBeenCalledWith(tags);
		expect(warn).not.toHaveBeenCalled();
		expect(await tagCache.hasBeenRevalidated(["prices"], Date.now())).toBe(
			true,
		);
	});
});

describe("ISR revalidation queue", () => {
	it("answers at once and revalidates the full URL in waitUntil", async () => {
		let release: () => void = () => undefined;
		const parked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tasks: Promise<unknown>[] = [];
		const revalidate = vi.fn(async () => {
			await parked;
			return new Response(null, {
				headers: { "x-nextjs-cache": "REVALIDATED" },
			});
		});
		const { facade } = createFacade({ revalidate });
		const { queue } = load({
			facade,
			waitUntil: (promise) => tasks.push(promise),
		});
		const message = {
			MessageBody: { host: "example.com", url: "/search?q=a" },
			MessageDeduplicationId: "a",
		};
		await queue.send(message);
		await queue.send(message);
		expect(tasks).toHaveLength(1);
		await vi.waitFor(() => expect(revalidate).toHaveBeenCalledTimes(1));
		expect(facade.lock).toHaveBeenCalledWith("/search?q=a");
		expect(revalidate).toHaveBeenCalledWith("/search?q=a", {
			"x-prerender-revalidate": "preview-id",
			"x-isr": "1",
		});
		await queue.send({
			...message,
			MessageBody: { host: "example.com", url: "/search?q=b" },
		});
		expect(tasks).toHaveLength(2);
		release();
		await Promise.all(tasks);
		await queue.send(message);
		expect(tasks).toHaveLength(3);
		await Promise.all(tasks);
	});

	it("skips the render when another pod holds the lock or the facade fails", async () => {
		const tasks: Promise<unknown>[] = [];
		const { facade } = createFacade({ lock: vi.fn(async () => false) });
		const { queue } = load({
			facade,
			waitUntil: (promise) => tasks.push(promise),
		});
		await queue.send({
			MessageBody: { host: "example.com", url: "/time" },
			MessageDeduplicationId: "t",
		});
		await Promise.all(tasks);
		expect(facade.revalidate).not.toHaveBeenCalled();

		const failing = createFacade({
			lock: vi.fn(async () => {
				throw new Error("broker down");
			}),
		});
		const loaded = load({
			facade: failing.facade,
			waitUntil: (promise) => tasks.push(promise),
		});
		await expect(
			loaded.queue.send({
				MessageBody: { host: "example.com", url: "/time" },
				MessageDeduplicationId: "t",
			}),
		).resolves.toBeUndefined();
		await expect(Promise.all(tasks)).resolves.toBeDefined();
		expect(loaded.warn).toHaveBeenCalled();
	});

	it("releases the lock after a success, so the next visit regenerates at once", async () => {
		const tasks: Promise<unknown>[] = [];
		let held = false;
		const unlock = vi.fn(async () => {
			held = false;
			return true;
		});
		const { facade } = createFacade({
			lock: vi.fn(async () => !held && (held = true)),
			unlock,
		});
		const { queue } = load({
			facade,
			waitUntil: (promise) => tasks.push(promise),
		});
		for (let visit = 1; visit <= 2; visit++) {
			await queue.send({
				MessageBody: { host: "example.com", url: "/time?x=1" },
				MessageDeduplicationId: "t",
			});
			await Promise.all(tasks);
			expect(facade.revalidate).toHaveBeenCalledTimes(visit);
			expect(unlock).toHaveBeenCalledTimes(visit);
		}
		expect(unlock).toHaveBeenCalledWith("/time?x=1");
		expect(
			vi.mocked(facade.revalidate).mock.invocationCallOrder[0],
		).toBeLessThan(unlock.mock.invocationCallOrder[0]);
	});

	it.each<[string, () => Promise<Response>]>([
		["throws", () => Promise.reject(new Error("render failed"))],
		[
			"answers with an error",
			() => Promise.resolve(new Response(null, { status: 500 })),
		],
		["does not regenerate", () => Promise.resolve(new Response(null))],
	])(
		"keeps the lock when the render %s, so the next visit starts none",
		async (_name, render) => {
			const tasks: Promise<unknown>[] = [];
			let held = false;
			const unlock = vi.fn(async () => true);
			const { facade } = createFacade({
				lock: vi.fn(async () => !held && (held = true)),
				unlock,
				revalidate: vi.fn(render),
			});
			const { queue, warn } = load({
				facade,
				waitUntil: (promise) => tasks.push(promise),
			});
			for (let visit = 0; visit < 2; visit++) {
				await queue.send({
					MessageBody: { host: "example.com", url: "/time" },
					MessageDeduplicationId: "t",
				});
				await Promise.all(tasks);
			}
			expect(facade.revalidate).toHaveBeenCalledTimes(1);
			expect(unlock).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalled();
		},
	);

	it("only warns when the lock cannot be released", async () => {
		const tasks: Promise<unknown>[] = [];
		const { facade } = createFacade({
			unlock: vi.fn(async () => {
				throw new Error("broker down");
			}),
		});
		const { queue, warn } = load({
			facade,
			waitUntil: (promise) => tasks.push(promise),
		});
		await queue.send({
			MessageBody: { host: "example.com", url: "/time" },
			MessageDeduplicationId: "t",
		});
		await expect(Promise.all(tasks)).resolves.toBeDefined();
		expect(warn).toHaveBeenCalled();
	});

	it("never releases a lock it did not take", async () => {
		const tasks: Promise<unknown>[] = [];
		const unlock = vi.fn(async () => true);
		const { facade } = createFacade({ lock: vi.fn(async () => false), unlock });
		const { queue } = load({
			facade,
			waitUntil: (promise) => tasks.push(promise),
		});
		await queue.send({
			MessageBody: { host: "example.com", url: "/time" },
			MessageDeduplicationId: "t",
		});
		await Promise.all(tasks);
		expect(unlock).not.toHaveBeenCalled();
	});

	it("ignores messages that are not a same-deployment path", async () => {
		const tasks: Promise<unknown>[] = [];
		const { facade } = createFacade();
		const { queue } = load({
			facade,
			waitUntil: (promise) => tasks.push(promise),
		});
		for (const url of ["https://evil.example/x", "//evil.example/x", ""]) {
			await queue.send({
				MessageBody: { host: "example.com", url },
				MessageDeduplicationId: url,
			});
		}
		expect(tasks).toHaveLength(0);
		expect(facade.lock).not.toHaveBeenCalled();
	});
});

describe("ISR override isolation", () => {
	it("never passes a project, deployment or host to the facade", async () => {
		const { facade } = createFacade();
		const { incrementalCache, tagCache } = load({ facade });
		await incrementalCache.get("/time", "cache");
		await incrementalCache.set("/time", { type: "app" }, "cache");
		await tagCache.writeTags(["prices"]);
		expect(vi.mocked(facade.get).mock.calls[0]).toEqual(["/time", "cache"]);
		expect(Object.keys(vi.mocked(facade.set).mock.calls[0][2])).toEqual([
			"cacheType",
			"revalidate",
		]);
		expect(facade.tags.revalidate).toHaveBeenCalledWith(["prices"]);
	});
});
