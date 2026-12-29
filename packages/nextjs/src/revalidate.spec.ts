import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
	NEXTJS_CACHE_RUNTIME_CODE,
	NEXTJS_CACHE_FACADE_NAME as SHARED_FACADE_NAME,
} from "@meetploy/shared";

import {
	NEXTJS_CACHE_FACADE_NAME,
	implicitPathTags,
	revalidatePath,
	revalidateTag,
	type RevalidatePathType,
} from "./revalidate.js";

const require = createRequire(import.meta.url);

// Next's server runtime expects the AsyncLocalStorage global Next.js sets up.
(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage ??=
	AsyncLocalStorage;

// Next's own implementation, run inside a minimal work store so the tags it
// would revalidate can be read back from `pendingRevalidatedTags`.
const nextRevalidate =
	require("next/dist/server/web/spec-extension/revalidate.js") as {
		revalidatePath: (path: string, type?: RevalidatePathType) => void;
	};
const { workAsyncStorage } =
	require("next/dist/server/app-render/work-async-storage.external.js") as {
		workAsyncStorage: {
			run: <T>(store: Record<string, unknown>, callback: () => T) => T;
		};
	};

function nextPathTags(path: string, type?: RevalidatePathType): string[] {
	const store: {
		route: string;
		incrementalCache: object;
		cacheLifeProfiles: object;
		pendingRevalidatedTags?: { tag: string }[];
	} = { route: "/cron", incrementalCache: {}, cacheLifeProfiles: {} };
	const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
	try {
		workAsyncStorage.run(store, () =>
			nextRevalidate.revalidatePath(path, type),
		);
	} finally {
		warn.mockRestore();
	}
	return (store.pendingRevalidatedTags ?? []).map(({ tag }) => tag);
}

const PLOY_CONTEXT_SYMBOL = Symbol.for("__ploy-context__");
const runtimeGlobal = globalThis as unknown as Record<string | symbol, unknown>;

/** Like the handler's wrapper: the facade is a non-enumerable env member. */
function useFacade(revalidate: (tags: string[]) => Promise<boolean>) {
	const env: Record<string, unknown> = { vars: {} };
	const facade = Object.freeze({
		tags: Object.freeze({ revalidate: vi.fn(revalidate) }),
	});
	Object.defineProperty(env, NEXTJS_CACHE_FACADE_NAME, {
		value: facade,
		enumerable: false,
	});
	useContext({ env, ctx: undefined, cf: undefined });
	return facade.tags.revalidate;
}

function useContext(context: unknown) {
	Object.defineProperty(globalThis, PLOY_CONTEXT_SYMBOL, {
		get: () => context,
		configurable: true,
	});
}

afterEach(() => {
	Reflect.deleteProperty(runtimeGlobal, PLOY_CONTEXT_SYMBOL);
	Reflect.deleteProperty(runtimeGlobal, "__PLOY_DEV_CONTEXT__");
	vi.restoreAllMocks();
});

describe("revalidatePath tag derivation", () => {
	const paths = [
		"/",
		"/index",
		"/a/",
		"/a/b",
		"/a/b/",
		"/blog/[slug]",
		"/café",
	];
	const types: (RevalidatePathType | undefined)[] = [
		undefined,
		"page",
		"layout",
	];

	it.each(paths.flatMap((path) => types.map((type) => [path, type] as const)))(
		"matches Next for %s with type %s",
		(path, type) => {
			expect(implicitPathTags(path, type)).toEqual(nextPathTags(path, type));
		},
	);

	it("produces the implicit tags Next uses, including the / and /index twins", () => {
		expect(implicitPathTags("/")).toEqual(["_N_T_/", "_N_T_/index"]);
		expect(implicitPathTags("/index")).toEqual(["_N_T_/index", "_N_T_/"]);
		expect(implicitPathTags("/a/")).toEqual(["_N_T_/a"]);
		expect(implicitPathTags("/a/b")).toEqual(["_N_T_/a/b"]);
		expect(implicitPathTags("/", "page")).toEqual(["_N_T_/page"]);
		expect(implicitPathTags("/a/", "layout")).toEqual(["_N_T_/a/layout"]);
		expect(implicitPathTags("/a/b", "page")).toEqual(["_N_T_/a/b/page"]);
	});

	it("uses the facade name the handler defines", () => {
		expect(NEXTJS_CACHE_FACADE_NAME).toBe(SHARED_FACADE_NAME);
	});
});

describe("revalidateTag and revalidatePath with the cache facade", () => {
	it("writes the tag, and the derived path tags, through the facade", async () => {
		const revalidate = useFacade(async () => true);
		await expect(revalidateTag("prices")).resolves.toBe(true);
		expect(revalidate).toHaveBeenLastCalledWith(["prices"]);
		await expect(revalidatePath("/")).resolves.toBe(true);
		expect(revalidate).toHaveBeenLastCalledWith(["_N_T_/", "_N_T_/index"]);
		await expect(revalidatePath("/blog/[slug]", "page")).resolves.toBe(true);
		expect(revalidate).toHaveBeenLastCalledWith(["_N_T_/blog/[slug]/page"]);
		// Encoded like Next's revalidateTag, so it matches the page's tags.
		await revalidateTag("prix-é");
		expect(revalidate).toHaveBeenLastCalledWith(["prix-%C3%A9"]);
	});

	it("fails open: a rejected write or a throwing facade resolves false and logs an error", async () => {
		const error = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		useFacade(async () => false);
		await expect(revalidateTag("prices")).resolves.toBe(false);
		expect(error).toHaveBeenLastCalledWith(
			expect.stringContaining('revalidateTag("prices") was not applied'),
		);

		useFacade(async () => {
			throw new Error("broker down");
		});
		await expect(revalidatePath("/prices")).resolves.toBe(false);
		expect(error).toHaveBeenLastCalledWith(
			expect.stringContaining("broker down"),
		);
	});

	it("throws only for invalid input, before touching the cache", async () => {
		const revalidate = useFacade(async () => true);
		await expect(revalidateTag("")).rejects.toThrow(TypeError);
		await expect(revalidateTag("x".repeat(257))).rejects.toThrow(
			"at most 256 characters",
		);
		await expect(revalidateTag(undefined as unknown as string)).rejects.toThrow(
			TypeError,
		);
		// Encoding can push a tag past the limit.
		await expect(revalidateTag("é".repeat(100))).rejects.toThrow(RangeError);
		await expect(revalidatePath("")).rejects.toThrow(TypeError);
		await expect(revalidatePath(`/${"a".repeat(256)}`)).rejects.toThrow(
			RangeError,
		);
		await expect(
			revalidatePath("/a", "route" as RevalidatePathType),
		).rejects.toThrow(TypeError);
		expect(revalidate).not.toHaveBeenCalled();
		await expect(revalidateTag("x".repeat(256))).resolves.toBe(true);
	});
});

/** The facade exactly as the handler's wrapper builds it, over a fake broker. */
function useRuntimeFacade(answer: () => unknown) {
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
			console: { warn: () => undefined },
			setTimeout,
		},
	) as (cache: unknown, endpoint: string, self: unknown) => unknown;
	const service = {
		fetch: vi.fn(async () => {
			const body = answer();
			if (body instanceof Error) {
				throw body;
			}
			return Response.json(body);
		}),
	};
	const env: Record<string, unknown> = { vars: {} };
	Object.defineProperty(env, NEXTJS_CACHE_FACADE_NAME, {
		value: initialize(service, "http://broker/isr/", undefined),
		enumerable: false,
	});
	useContext({ env, ctx: undefined, cf: undefined });
	return service.fetch;
}

describe("the M2 tag-write contract through the handler's facade", () => {
	it("resolves true and logs no error once the broker stored the tags", async () => {
		const error = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		const fetch = useRuntimeFacade(() => ({ success: true, stored: true }));
		await expect(revalidateTag("prices")).resolves.toBe(true);
		await expect(revalidatePath("/prices")).resolves.toBe(true);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(error).not.toHaveBeenCalled();
	});

	it("resolves true for a project-stale degrade, which is logged but not an error", async () => {
		const error = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		useRuntimeFacade(() => ({
			success: true,
			stored: false,
			degraded: "project-stale",
			reason: "tag_count",
		}));
		await expect(revalidateTag("prices")).resolves.toBe(true);
		await expect(revalidatePath("/prices", "page")).resolves.toBe(true);
		expect(error).not.toHaveBeenCalled();
		expect(warn).toHaveBeenLastCalledWith(
			expect.stringContaining("project-stale: tag_count"),
		);
	});

	it("resolves false and logs an error when the broker failed open", async () => {
		const error = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		useRuntimeFacade(() => ({ success: false, error: "circuit_open" }));
		await expect(revalidateTag("prices")).resolves.toBe(false);
		expect(error).toHaveBeenLastCalledWith(
			expect.stringContaining(
				'revalidateTag("prices") was not applied, retry it: circuit_open',
			),
		);
	});

	it("resolves false and logs an error when a write is refused without a degrade", async () => {
		const error = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		useRuntimeFacade(() => ({ success: true, stored: false, reason: "quota" }));
		await expect(revalidatePath("/prices")).resolves.toBe(false);
		expect(error).toHaveBeenLastCalledWith(
			expect.stringContaining("was not applied, retry it: quota"),
		);
	});

	it("resolves false and logs an error when the broker is unreachable", async () => {
		const error = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		useRuntimeFacade(() => new Error("connection refused"));
		await expect(revalidateTag("prices")).resolves.toBe(false);
		expect(error).toHaveBeenLastCalledWith(
			expect.stringContaining("broker unreachable or timed out"),
		);
	});
});

describe("without the cache facade", () => {
	it("warns once and resolves false outside a context or a non-isr deployment", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		await expect(revalidateTag("prices")).resolves.toBe(false);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining("nextjs.cache: isr"),
		);

		// A deployment without isr: a context whose env has no facade.
		useContext({ env: { vars: {}, CACHE: {} } });
		await expect(revalidatePath("/prices")).resolves.toBe(false);
		await expect(revalidateTag("prices")).resolves.toBe(false);
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it("is a logged no-op in ploy dev", async () => {
		const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
		const devContext = { env: { vars: {} }, cf: undefined, ctx: undefined };
		runtimeGlobal.__PLOY_DEV_CONTEXT__ = devContext;
		await expect(revalidateTag("prices")).resolves.toBe(false);
		await expect(revalidatePath("/prices", "page")).resolves.toBe(false);
		expect(info).toHaveBeenCalledTimes(2);
		expect(info).toHaveBeenLastCalledWith(
			expect.stringContaining(
				'[ploy dev] revalidatePath("/prices", "page") is a no-op',
			),
		);
	});
});
