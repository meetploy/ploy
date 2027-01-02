import { AsyncLocalStorage } from "node:async_hooks";
import { Console } from "node:console";
import { createRequire } from "node:module";
import { posix } from "node:path";
import { Writable } from "node:stream";
import { runInContext, runInNewContext } from "node:vm";
import { gunzipSync } from "node:zlib";

import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	DB_RUNTIME_CODE_PRODUCTION,
	MAX_LOG_FIELD_CHARS,
	memoryLimitAnswer,
	NEXTJS_CACHE_FACADE_NAME,
	NEXTJS_CACHE_RUNTIME_CODE,
	withRequestAttribution,
} from "@meetploy/shared";

import { PLOY_CONTEXT_RUNTIME_CODE } from "./context-runtime.js";
import * as serveModule from "./serve.js";
import {
	aiCredentialRuntimeCode,
	buildWorkerConsoleCode,
	compressHandlerResponse,
	compressResponse,
	cpuLimitExceededLogMessage,
	cpuLimitExceededResponse,
	isCpuLimitExceededError,
	isMemoryLimitExceededError,
	memoryLimitExceededAttribution,
	memoryLimitExceededLogMessage,
	memoryLimitExceededResponse,
	entrypointOptions,
	invocationCpuLimitMs,
	invocationKind,
	generateWrapperCode,
	resolvePublicProtocol,
	shouldRunWorkerFirst,
	shouldUseLegacyAssetFallback,
	tryServeDynamicAsset,
	workerStartupLimits,
	type WrapperConfig,
} from "./serve.js";

import type { BuildManifest } from "./load.js";
import type { ScopedServiceProps } from "./scoped-service.js";

const nextRequestContextSymbol = Symbol.for("@next/request-context");

class FakeAsyncLocalStorage<T> {
	private store: T | undefined;

	public run<TResult>(value: T, handler: () => TResult): TResult {
		const previousStore = this.store;
		this.store = value;
		try {
			return handler();
		} finally {
			this.store = previousStore;
		}
	}

	public getStore(): T | undefined {
		return this.store;
	}
}

function loadPloyContextRuntime(): {
	runWithPloyContext: <TResult>(
		context: {
			ctx?: { waitUntil?: (promise: Promise<unknown>) => void };
		},
		handler: () => TResult,
	) => TResult;
	globalThis: Record<symbol, unknown>;
} {
	const executableSource = PLOY_CONTEXT_RUNTIME_CODE.replace(
		'import { AsyncLocalStorage } from "node:async_hooks";\n',
		"",
	).replaceAll("export function ", "function ");
	const runtimeGlobal: Record<symbol | string, unknown> = {
		AsyncLocalStorage: FakeAsyncLocalStorage,
	};
	runtimeGlobal.globalThis = runtimeGlobal;

	const runtimeExports = runInNewContext(
		`${executableSource}\n({ runWithPloyContext })`,
		runtimeGlobal,
	) as {
		runWithPloyContext: <TResult>(
			context: {
				ctx?: { waitUntil?: (promise: Promise<unknown>) => void };
			},
			handler: () => TResult,
		) => TResult;
	};

	return {
		...runtimeExports,
		globalThis: runtimeGlobal as Record<symbol, unknown>,
	};
}

function loadPloyContextRuntimeWithGlobals(
	runtimeGlobal: Record<symbol | string, unknown>,
): {
	runWithPloyContext: <TResult>(
		context: {
			ctx?: { waitUntil?: (promise: Promise<unknown>) => void };
		},
		handler: () => TResult,
	) => TResult;
	globalThis: Record<symbol, unknown>;
} {
	const executableSource = PLOY_CONTEXT_RUNTIME_CODE.replace(
		'import { AsyncLocalStorage } from "node:async_hooks";\n',
		"",
	).replaceAll("export function ", "function ");
	runtimeGlobal.AsyncLocalStorage = FakeAsyncLocalStorage;
	runtimeGlobal.globalThis = runtimeGlobal;

	const runtimeExports = runInNewContext(
		`${executableSource}\n({ runWithPloyContext })`,
		runtimeGlobal,
	) as {
		runWithPloyContext: <TResult>(
			context: {
				ctx?: { waitUntil?: (promise: Promise<unknown>) => void };
			},
			handler: () => TResult,
		) => TResult;
	};

	return {
		...runtimeExports,
		globalThis: runtimeGlobal as Record<symbol, unknown>,
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("shouldRunWorkerFirst", () => {
	it.each<[string, string[], boolean]>([
		["/api/users", ["/api/*"], true],
		["/api/", ["/api/*"], true],
		["/api", ["/api/*"], false],
		["/v1/api/users", ["/api/*"], false],
		["/api/docs/intro", ["/api/*", "!/api/docs/*"], false],
		["/api/users", ["/api/*", "!/api/docs/*"], true],
		["/anything/else", ["*"], true],
		["/exact", ["/exact"], true],
		["/exact/more", ["/exact"], false],
		["/a.json", ["/*.json"], true],
		["/axjson", ["/*.json"], false],
		["/a.json/b", ["/*.json"], false],
		["/en/blog/post/edit", ["/*/blog/*/edit"], true],
		["/en/blog/edit", ["/*/blog/*/edit"], false],
		["/abab", ["/*ab*ab"], true],
		["/ab", ["/*ab*ab"], false],
		["/aba", ["/aba*aba"], false],
		["/abcabc", ["/**abc"], true],
		["/a", ["/a**"], true],
		["/a", [""], false],
	])("%s with %j is %s", (pathname, patterns, expected) => {
		expect(shouldRunWorkerFirst(pathname, patterns)).toBe(expected);
	});

	it("matches long paths against several wildcards", () => {
		const start = performance.now();
		expect(shouldRunWorkerFirst(`/${"a".repeat(180)}`, ["/*a*a*a*a*b"])).toBe(
			false,
		);
		expect(performance.now() - start).toBeLessThan(500);
	});
});

describe("shouldUseLegacyAssetFallback", () => {
	it("serves framework assets for module-pack-only manifests", () => {
		expect(
			shouldUseLegacyAssetFallback(
				{ version: 1, modulePack: "ploy-modules.pack.gz" },
				"/_next/static/font.woff2",
			),
		).toBe(true);
	});

	it("uses configured asset handling when the manifest declares assets", () => {
		expect(
			shouldUseLegacyAssetFallback(
				{ version: 1, assets: { binding: "ASSETS" } },
				"/_next/static/font.woff2",
			),
		).toBe(false);
	});

	it("does not treat extensionless application routes as legacy assets", () => {
		expect(
			shouldUseLegacyAssetFallback(
				{ version: 1, modulePack: "ploy-modules.pack.gz" },
				"/dashboard",
			),
		).toBe(false);
	});
});

describe("tryServeDynamicAsset", () => {
	let fsDirCounter = 0;

	function createAssetStore(objects: Record<string, string>) {
		const fsDir = `sites/project/deployment-${String(fsDirCounter++)}/`;
		const stored = new Map(
			Object.entries(objects).map(([key, value]) => [`${fsDir}${key}`, value]),
		);
		const s3Client = {
			getObject: vi.fn((key: string) =>
				Promise.resolve(stored.get(key) ?? null),
			),
			getObjectResponse: vi.fn((key: string) => {
				const value = stored.get(key);
				return Promise.resolve(
					value === undefined ? null : new Response(value),
				);
			}),
		};
		return { fsDir, s3Client };
	}

	function indexed(paths: string[]): Record<string, string> {
		return {
			"ploy-assets.json": JSON.stringify({ version: 1, paths }),
			...Object.fromEntries(
				paths.map((path) => [`assets${path}`, `body of ${path}`]),
			),
		};
	}

	const indexedManifest: BuildManifest = {
		version: 1,
		assets: { index: "ploy-assets.json" },
	};

	function serve(
		store: ReturnType<typeof createAssetStore>,
		pathname: string,
		manifest: BuildManifest,
		headers: Record<string, string> = {},
		options: { mode?: "static" } = {},
	) {
		return tryServeDynamicAsset(
			store.s3Client,
			store.fsDir,
			pathname,
			new Request(`https://app.example${pathname}`, { headers }),
			manifest,
			options,
		);
	}

	it("caches content-hashed assets for a year and revalidates the rest", async () => {
		const store = createAssetStore(
			indexed(["/assets/index-BxT3nq9a.js", "/about.html", "/favicon.ico"]),
		);

		const hashed = await serve(
			store,
			"/assets/index-BxT3nq9a.js",
			indexedManifest,
		);
		expect(hashed?.headers.get("Cache-Control")).toBe(
			"public, max-age=31536000, immutable",
		);
		const page = await serve(store, "/about", indexedManifest);
		expect(page?.headers.get("Cache-Control")).toBe(
			"public, max-age=0, must-revalidate",
		);
		const favicon = await serve(store, "/favicon.ico", indexedManifest);
		expect(favicon?.headers.get("Cache-Control")).toBe(
			"public, max-age=3600, s-maxage=14400",
		);
	});

	describe("static sites", () => {
		const staticSite = { mode: "static" } as const;

		it.each([true, false])(
			"resolves static routes with index=%s",
			async (withIndex) => {
				const paths = [
					"/index.html",
					"/docs/index.html",
					"/about.html",
					"/both.html",
					"/both/index.html",
					"/exact",
					"/exact.html",
					"/v1.2/docs.html",
				];
				const store = createAssetStore(indexed(paths));
				const manifest = withIndex ? indexedManifest : { version: 1 };
				const visit = (path: string, headers: Record<string, string> = {}) =>
					serve(store, path, manifest, headers, staticSite);
				for (const [path, file] of Object.entries({
					"/": "/index.html",
					"/exact": "/exact",
					"/about": "/about.html",
					"/about/": "/about.html",
					"/docs/": "/docs/index.html",
					"/both": "/both.html",
					"/both/": "/both/index.html",
					"/v1.2/docs": "/v1.2/docs.html",
					"/v1.2/other": "/index.html",
					"/settings": "/index.html",
					"/users/john.doe": "/index.html",
				})) {
					const page = await visit(path);
					expect(await page?.text(), path).toBe(`body of ${file}`);
					expect(page?.status).toBe(200);
				}
				for (const headers of [
					{ Accept: "text/html" },
					{ "Sec-Fetch-Dest": "document" },
				] as Record<string, string>[]) {
					expect(await (await visit("/users/john.doe", headers))?.text()).toBe(
						"body of /index.html",
					);
					for (const file of ["/missing.png", "/missing.js", "/missing.css"]) {
						expect((await visit(file, headers))?.status).toBe(404);
					}
				}
				expect(
					(await visit("/api/users", { Accept: "application/json" }))?.status,
				).toBe(404);
				const request = (method: string, headers?: HeadersInit) =>
					tryServeDynamicAsset(
						store.s3Client,
						store.fsDir,
						"/about",
						new Request("https://app.example/about", { method, headers }),
						manifest,
						staticSite,
					);
				const head = await request("HEAD");
				expect(head?.status).toBe(200);
				expect(head?.body).toBeNull();
				expect(head?.headers.get("Cache-Control")).toBe(
					"public, max-age=0, must-revalidate",
				);
				const etag = head!.headers.get("ETag")!;
				expect((await request("GET", { "If-None-Match": etag }))?.status).toBe(
					304,
				);
				const post = await request("POST");
				expect(post?.status).toBe(405);
				expect(post?.headers.get("Allow")).toBe("GET, HEAD");
				const redirect = await tryServeDynamicAsset(
					store.s3Client,
					store.fsDir,
					"/docs",
					new Request("https://app.example/docs?dpl=pin&x=1"),
					manifest,
					staticSite,
				);
				expect(redirect?.status).toBe(308);
				expect(redirect?.headers.get("Location")).toBe("/docs/?dpl=pin&x=1");
				if (!withIndex) {
					expect(store.s3Client.getObject).not.toHaveBeenCalled();
				}
			},
		);

		it.each([true, false])(
			"prefers the nearest error page unless configured otherwise with index=%s",
			async (withIndex) => {
				const store = createAssetStore(
					indexed(["/index.html", "/docs/404.html", "/404.html"]),
				);
				const visit = (
					path: string,
					notFoundHandling?: "none" | "404-page" | "single-page-application",
				) =>
					serve(
						store,
						path,
						{
							version: 1,
							assets: {
								...(withIndex ? indexedManifest.assets : {}),
								notFoundHandling,
							},
						},
						{},
						staticSite,
					);
				expect(await (await visit("/404"))?.text()).toBe("body of /404.html");
				for (const path of ["/docs/a/b", "/docs/a/"]) {
					const page = await visit(path);
					expect(page?.status).toBe(404);
					expect(await page?.text()).toBe("body of /docs/404.html");
				}
				const missing = await visit("/missing");
				expect(missing?.status).toBe(404);
				expect(await missing?.text()).toBe("body of /404.html");
				expect(await (await visit("/missing", "none"))?.text()).toBe(
					"Not Found",
				);
				expect(
					await (await visit("/missing", "single-page-application"))?.text(),
				).toBe("body of /index.html");
				expect((await visit("/missing", "404-page"))?.status).toBe(404);
			},
		);

		it("never starts a worker on a recorded static site without a manifest", async () => {
			const get = vi.fn();
			const env = {
				loader: { get },
				S3_BUCKET: "ploy",
				S3_ENDPOINT: "http://s3.local",
				S3_REGION: "us-east-1",
				S3_ACCESS_KEY_ID: "key",
				S3_SECRET_ACCESS_KEY: "secret",
				s3: {
					fetch: async (url: string | Request) =>
						String(url).endsWith("/assets/404.html")
							? new Response("error page")
							: new Response("missing", { status: 404 }),
				},
				memoryCache: {
					read: async () => ({
						manifest: null,
						deployment: {
							projectId: "project",
							deploymentId: "deployment",
							organizationId: "org",
							projectKind: "static",
							deploymentKind: "static",
						},
					}),
				},
			};
			const visit = (method: string) =>
				serveModule.default.fetch(
					new Request("https://site.example/missing?dpl=deployment", {
						method,
					}),
					env as never,
					{} as never,
				);
			const page = await visit("GET");
			expect(page.status).toBe(404);
			expect(await page.text()).toBe("error page");
			expect((await visit("POST")).status).toBe(405);
			expect(get).not.toHaveBeenCalled();
		});

		it("skips storage for indexed misses", async () => {
			const store = createAssetStore(indexed(["/index.html"]));
			expect(
				(await serve(store, "/missing.png", indexedManifest, {}, staticSite))
					?.status,
			).toBe(404);
			expect(store.s3Client.getObjectResponse).not.toHaveBeenCalled();
		});
	});

	it("never reads storage outside the assets for decoded dot segments", async () => {
		// `/x%2F..%2F..%2Fworker.js` survives URL normalization and decodes to this.
		const store = createAssetStore({
			"worker.js": "server source",
			"assets/index.html": "home",
		});

		for (const pathname of ["/x/../../worker.js", "/_next/./../../worker.js"]) {
			expect(
				await serve(store, pathname, { version: 1 }, {}, { mode: "static" }),
			).toBeNull();
			expect(await serve(store, pathname, { version: 1, assets: {} })).toBe(
				null,
			);
		}
		expect(store.s3Client.getObjectResponse).not.toHaveBeenCalled();
	});

	it("still serves files whose names contain dots", async () => {
		const files = [
			"/.well-known/security.txt",
			"/static/file..name.js",
			"/.hidden",
		];
		const store = createAssetStore(
			Object.fromEntries(files.map((file) => [`assets${file}`, file])),
		);

		for (const file of files) {
			const response = await serve(
				store,
				file,
				{ version: 1 },
				{},
				{ mode: "static" },
			);
			expect(await response?.text(), file).toBe(file);
		}
	});

	it("runs the worker without asset lookups when the index has no match", async () => {
		const store = createAssetStore(indexed(["/about.html"]));

		expect(await serve(store, "/dashboard", indexedManifest)).toBeNull();
		expect(await serve(store, "/api/data.json", indexedManifest)).toBeNull();

		expect(store.s3Client.getObjectResponse).not.toHaveBeenCalled();
		expect(store.s3Client.getObject).toHaveBeenCalledTimes(1);
	});

	it.each([
		["/index.HTML", "text/html; charset=utf-8"],
		["/feed.xml", "application/xml; charset=utf-8"],
		["/site.webmanifest", "application/manifest+json; charset=utf-8"],
		["/file.pdf", "application/pdf"],
		["/movie.Mp4", "video/mp4"],
		["/clip.webm", "video/webm"],
		["/sound.mp3", "audio/mpeg"],
		["/picture.avif", "image/avif"],
		["/photo.PNG", "image/png"],
		["/lib.wasm", "application/wasm"],
		["/app.js.map", "application/json; charset=utf-8"],
		["/README.md", "text/markdown; charset=utf-8"],
		["/report.csv", "text/csv; charset=utf-8"],
		["/app.mjs", "application/javascript; charset=utf-8"],
		["/style.css", "text/css; charset=utf-8"],
		["/unknown.constructor", "application/octet-stream"],
	])(
		"serves %s with the right type with and without an index",
		async (path, type) => {
			for (const manifest of [indexedManifest, { version: 1 }]) {
				const store = createAssetStore(indexed([path]));
				const response = await serve(
					store,
					path,
					manifest,
					{},
					{ mode: "static" },
				);
				expect(response?.headers.get("Content-Type")).toBe(type);
			}
		},
	);

	it("fetches only the indexed candidate", async () => {
		const store = createAssetStore(indexed(["/docs/index.html"]));

		const response = await serve(store, "/docs", indexedManifest);

		expect(await response?.text()).toBe("body of /docs/index.html");
		expect(response?.headers.get("Content-Type")).toBe(
			"text/html; charset=utf-8",
		);
		expect(store.s3Client.getObjectResponse).toHaveBeenCalledTimes(1);
		expect(store.s3Client.getObjectResponse).toHaveBeenCalledWith(
			`${store.fsDir}assets/docs/index.html`,
		);
	});

	it("matches the decoded request path against stored file names", async () => {
		const store = createAssetStore(indexed(["/caf\u00e9.html"]));

		const response = await serve(store, "/caf\u00e9", indexedManifest);

		expect(await response?.text()).toBe("body of /caf\u00e9.html");
		expect(store.s3Client.getObjectResponse).toHaveBeenCalledWith(
			`${store.fsDir}assets/caf\u00e9.html`,
		);
	});

	it("resolves SPA and 404 fallbacks from the index", async () => {
		const spa = createAssetStore(indexed(["/index.html"]));
		const spaResponse = await serve(
			spa,
			"/settings",
			{
				version: 1,
				assets: {
					index: "ploy-assets.json",
					notFoundHandling: "single-page-application",
				},
			},
			{ Accept: "text/html" },
		);
		expect(await spaResponse?.text()).toBe("body of /index.html");
		expect(spa.s3Client.getObjectResponse).toHaveBeenCalledTimes(1);

		const notFound = createAssetStore(indexed(["/404.html"]));
		const notFoundResponse = await serve(notFound, "/a/b/c", {
			version: 1,
			assets: { index: "ploy-assets.json", notFoundHandling: "404-page" },
		});
		expect(notFoundResponse?.status).toBe(404);
		expect(await notFoundResponse?.text()).toBe("body of /404.html");
		expect(notFound.s3Client.getObjectResponse).toHaveBeenCalledTimes(1);
	});

	it("reuses the cached index across requests", async () => {
		const store = createAssetStore(indexed(["/about.html"]));

		await serve(store, "/one", indexedManifest);
		await serve(store, "/two", indexedManifest);

		expect(store.s3Client.getObject).toHaveBeenCalledTimes(1);
	});

	it("probes storage for deployments without an index", async () => {
		const store = createAssetStore({ "assets/about.html": "about" });

		expect(
			await serve(store, "/dashboard", { version: 1, assets: {} }),
		).toBeNull();
		const response = await serve(store, "/about", { version: 1, assets: {} });

		expect(await response?.text()).toBe("about");
		expect(store.s3Client.getObject).not.toHaveBeenCalled();
		expect(store.s3Client.getObjectResponse).toHaveBeenCalledTimes(3);
	});

	it("falls back to probing when the index cannot be read", async () => {
		const store = createAssetStore({ "assets/about.html": "about" });
		store.s3Client.getObject.mockRejectedValue(new Error("storage down"));
		vi.spyOn(console, "error").mockImplementation(() => undefined);

		const response = await serve(store, "/about", indexedManifest);
		await serve(store, "/other", indexedManifest);

		expect(await response?.text()).toBe("about");
		expect(store.s3Client.getObject).toHaveBeenCalledTimes(1);
	});

	it("remembers a missing index instead of refetching it", async () => {
		const store = createAssetStore({ "assets/about.html": "about" });
		vi.spyOn(console, "warn").mockImplementation(() => undefined);

		await serve(store, "/one", indexedManifest);
		const response = await serve(store, "/about", indexedManifest);

		expect(await response?.text()).toBe("about");
		expect(store.s3Client.getObject).toHaveBeenCalledTimes(1);
	});

	it("ignores index names other than the platform object", async () => {
		const store = createAssetStore({ "assets/about.html": "about" });

		const response = await serve(store, "/about", {
			version: 1,
			assets: { index: "../other/ploy-assets.json" },
		});

		expect(await response?.text()).toBe("about");
		expect(store.s3Client.getObject).not.toHaveBeenCalled();
	});
});

describe("resolvePublicProtocol", () => {
	it("serves http locally", () => {
		expect(resolvePublicProtocol({})).toBe("http");
		expect(resolvePublicProtocol({ NODE_ENV: "test" })).toBe("http");
	});

	it("defaults to https in production", () => {
		expect(resolvePublicProtocol({ NODE_ENV: "production" })).toBe("https");
	});

	it("lets the configured protocol win over the environment default", () => {
		expect(
			resolvePublicProtocol({
				NODE_ENV: "production",
				PUBLIC_PROTOCOL: "http",
			}),
		).toBe("http");
		expect(
			resolvePublicProtocol({ NODE_ENV: "test", PUBLIC_PROTOCOL: "HTTPS " }),
		).toBe("https");
	});

	it("ignores an unusable configured protocol", () => {
		expect(resolvePublicProtocol({ PUBLIC_PROTOCOL: "ftp" })).toBe("http");
		expect(
			resolvePublicProtocol({ NODE_ENV: "production", PUBLIC_PROTOCOL: "" }),
		).toBe("https");
	});
});

describe("compressResponse", () => {
	const body = `<!doctype html>${"Ploy response compression ".repeat(100)}`;

	it("compresses eligible responses when the client accepts gzip", async () => {
		const response = compressResponse(
			new Request("https://example.com", {
				headers: { "Accept-Encoding": "br, gzip" },
			}),
			new Response(body, {
				headers: {
					"Content-Length": String(new TextEncoder().encode(body).byteLength),
					"Content-Type": "text/html; charset=utf-8",
					ETag: '"response-v1"',
					Vary: "RSC",
				},
			}),
		);

		expect(response.headers.get("Content-Encoding")).toBe("gzip");
		expect(response.headers.get("Content-Length")).toBeNull();
		expect(response.headers.get("ETag")).toBe('W/"response-v1"');
		expect(response.headers.get("Vary")).toBe("RSC, Accept-Encoding");
		expect(
			gunzipSync(Buffer.from(await response.arrayBuffer())).toString(),
		).toBe(body);
	});

	it("serves identity content when gzip is explicitly rejected", async () => {
		const response = compressResponse(
			new Request("https://example.com", {
				headers: { "Accept-Encoding": "gzip;q=0, *;q=1" },
			}),
			new Response(body, {
				headers: { "Content-Type": "application/javascript" },
			}),
		);

		expect(response.headers.get("Content-Encoding")).toBeNull();
		expect(response.headers.get("Vary")).toBe("Accept-Encoding");
		expect(await response.text()).toBe(body);
	});

	it("does not recompress an encoded response", async () => {
		const compressedBody = new TextEncoder().encode("already compressed");
		const original = new Response(compressedBody, {
			headers: {
				"Content-Encoding": "br",
				"Content-Type": "text/plain",
			},
		});
		const response = compressResponse(
			new Request("https://example.com", {
				headers: { "Accept-Encoding": "gzip" },
			}),
			original,
		);

		expect(response).toBe(original);
		expect(response.headers.get("Content-Encoding")).toBe("br");
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(
			compressedBody,
		);
	});

	it.each([
		["an image", { "Content-Type": "image/png" }],
		[
			"a small response",
			{ "Content-Length": "100", "Content-Type": "text/plain" },
		],
		[
			"a no-transform response",
			{ "Cache-Control": "public, no-transform", "Content-Type": "text/plain" },
		],
	])("does not compress %s", (_name, headers) => {
		const original = new Response(body, { headers });
		const response = compressResponse(
			new Request("https://example.com", {
				headers: { "Accept-Encoding": "gzip" },
			}),
			original,
		);

		expect(response).toBe(original);
		expect(response.headers.get("Content-Encoding")).toBeNull();
	});
});

describe("entrypointOptions", () => {
	it("passes a deployment's CPU limit to the worker loader", () => {
		expect(entrypointOptions(1000)).toEqual({ limits: { cpuMs: 1000 } });
	});

	it.each([undefined, 0, -1, 1.5])("sets no limit for %j", (cpuLimitMs) => {
		expect(entrypointOptions(cpuLimitMs)).toBeUndefined();
	});
});

describe("workerStartupLimits", () => {
	it("limits startup to 5 s by default", () => {
		expect(workerStartupLimits(undefined)).toEqual({
			limits: { startupCpuMs: 5_000 },
		});
	});

	it("takes an override", () => {
		expect(workerStartupLimits(" 2000 ")).toEqual({
			limits: { startupCpuMs: 2_000 },
		});
	});

	it("turns the limit off with 0", () => {
		expect(workerStartupLimits("0")).toEqual({});
	});

	it.each(["-1", "1.5", "abc"])("ignores an invalid override %j", (raw) => {
		expect(workerStartupLimits(raw)).toEqual({
			limits: { startupCpuMs: 5_000 },
		});
	});
});

describe("invocationKind", () => {
	const request = (headers: Record<string, string>) =>
		new Request("http://handler/", { headers });

	it.each([
		["X-Ploy-Cron-Trigger", "true", "cron"],
		["X-Ploy-Queue-Message", "msg_1", "queue"],
		["X-Ploy-Workflow-Execute", "exec_1", "workflow"],
		["X-Ploy-Timer-Fire", "true", "timer"],
		["X-Ploy-Email-Trigger", "true", "email"],
	])("classifies a trusted %s request", (header, value, kind) => {
		expect(
			invocationKind(
				request({ "X-Ploy-Trusted-Internal": "true", [header]: value }),
			),
		).toBe(kind);
	});

	it("treats job headers without the trusted marker as a request", () => {
		expect(invocationKind(request({ "X-Ploy-Cron-Trigger": "true" }))).toBe(
			"request",
		);
	});

	it("treats a plain trusted request as a request", () => {
		expect(invocationKind(request({ "X-Ploy-Trusted-Internal": "true" }))).toBe(
			"request",
		);
	});
});

describe("invocationCpuLimitMs", () => {
	const deployment = {
		cpuLimitMs: 1_000,
		jobCpuLimitsMs: { cron: 10_000, queue: 5_000 },
	};

	it("uses the request limit for requests", () => {
		expect(invocationCpuLimitMs(deployment, "request")).toBe(1_000);
	});

	it("uses a job's own limit", () => {
		expect(invocationCpuLimitMs(deployment, "cron")).toBe(10_000);
	});

	it("leaves a job without a limit unlimited", () => {
		expect(invocationCpuLimitMs(deployment, "workflow")).toBeUndefined();
	});

	it("falls back to the request limit when the resolver sends no job limits", () => {
		expect(invocationCpuLimitMs({ cpuLimitMs: 1_000 }, "queue")).toBe(1_000);
	});
});

describe("CPU limit errors", () => {
	it.each([
		"Worker exceeded CPU time limit.",
		"Worker exceeded CPU time limit during startup.",
	])("recognizes %j", (message) => {
		expect(isCpuLimitExceededError(new Error(message))).toBe(true);
	});

	it.each([new Error("boom"), "Worker exceeded CPU time limit.", undefined])(
		"ignores %j",
		(error) => {
			expect(isCpuLimitExceededError(error)).toBe(false);
		},
	);

	it("answers 503 and says whether startup or the request ran out", async () => {
		const request = cpuLimitExceededResponse(
			new Error("Worker exceeded CPU time limit."),
			false,
		);
		const startup = cpuLimitExceededResponse(
			new Error("Worker exceeded CPU time limit during startup."),
			false,
		);
		expect(request.status).toBe(503);
		expect(request.headers.get("Cache-Control")).toBe("no-store");
		expect(await request.text()).toBe("Worker exceeded its CPU time limit.\n");
		expect(await startup.text()).toContain("while starting up");
	});

	it("logs the request limit the deployment ran into", () => {
		expect(
			cpuLimitExceededLogMessage(
				new Error("Worker exceeded CPU time limit."),
				"request",
				{ invocation: 1_000, startup: 5_000 },
			),
		).toBe(
			"Request used more than its CPU time limit of 1000 ms and was stopped.",
		);
		expect(
			cpuLimitExceededLogMessage(
				new Error("Worker exceeded CPU time limit."),
				"cron",
				{ invocation: 10_000 },
			),
		).toBe(
			"Cron run used more than its CPU time limit of 10000 ms and was stopped.",
		);
	});

	it("logs the startup limit for top-level code", () => {
		expect(
			cpuLimitExceededLogMessage(
				new Error("Worker exceeded CPU time limit during startup."),
				"request",
				{ invocation: 1_000, startup: 5_000 },
			),
		).toContain("startup CPU time limit of 5000 ms");
	});

	it("answers platform job delivery with a non-retryable 500", () => {
		expect(
			cpuLimitExceededResponse(
				new Error("Worker exceeded CPU time limit."),
				true,
			).status,
		).toBe(500);
	});
});

describe("memory limit errors", () => {
	const stopped = new Error("Worker exceeded memory limit.");
	const paused = new Error(
		"Worker exceeded memory limit repeatedly and is paused.",
	);

	it.each([stopped, paused, new Error("Worker has exceeded memory limit.")])(
		"recognizes %j",
		(error) => {
			expect(isMemoryLimitExceededError(error)).toBe(true);
		},
	);

	it.each([
		new Error("boom"),
		new Error("Worker exceeded CPU time limit."),
		"Worker exceeded memory limit.",
		undefined,
	])("ignores %j", (error) => {
		expect(isMemoryLimitExceededError(error)).toBe(false);
	});

	it("answers 503 and says whether the worker is paused", async () => {
		const response = memoryLimitExceededResponse(stopped);
		expect(response.status).toBe(503);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(await response.text()).toBe("Worker exceeded its memory limit.\n");
		expect(await memoryLimitExceededResponse(paused).text()).toBe(
			"Worker exceeded its memory limit repeatedly and is paused for a moment.\n",
		);
	});

	it.each([
		["stopped", stopped],
		["paused", paused],
	])("lets platform job delivery retry a %s worker", (answer, error) => {
		const response = withRequestAttribution(
			memoryLimitExceededResponse(error),
			"request",
			memoryLimitExceededAttribution(error),
		);
		expect(response.status).toBe(503);
		expect(memoryLimitAnswer(response)).toBe(answer);
	});

	it("logs what happened to the invocation", () => {
		expect(memoryLimitExceededLogMessage(stopped, "cron")).toBe(
			"Cron run was stopped because the worker exceeded its memory limit.",
		);
		expect(memoryLimitExceededLogMessage(paused, "request")).toBe(
			"Request was not run: the worker exceeded its memory limit repeatedly and is paused for a moment.",
		);
	});
});

describe("compressHandlerResponse", () => {
	const body = `<!doctype html>${"Ploy response compression ".repeat(100)}`;
	const request = () =>
		new Request("https://example.com", {
			headers: { "Accept-Encoding": "gzip" },
		});
	const html = () =>
		new Response(body, { headers: { "Content-Type": "text/html" } });

	it.each([undefined, "", "handler"])(
		"compresses in the handler when RESPONSE_COMPRESSION is %j",
		(mode) => {
			const response = compressHandlerResponse(request(), html(), mode);

			expect(response.headers.get("Content-Encoding")).toBe("gzip");
		},
	);

	it("leaves compression to the edge when RESPONSE_COMPRESSION is edge", async () => {
		const original = html();
		const response = compressHandlerResponse(request(), original, " Edge ");

		expect(response).toBe(original);
		expect(response.headers.get("Content-Encoding")).toBeNull();
		expect(await response.text()).toBe(body);
	});
});

describe("PLOY_CONTEXT_RUNTIME_CODE", () => {
	it("lets Next.js initialize request context later and binds waitUntil", () => {
		const { runWithPloyContext, globalThis: runtimeGlobal } =
			loadPloyContextRuntime();
		const waitUntil = vi.fn();
		const requestContext = {
			marker: "next",
			storage: { ready: true },
			get: () => ({ existing: true }),
		};

		expect(runtimeGlobal[nextRequestContextSymbol]).toBeUndefined();
		runtimeGlobal[nextRequestContextSymbol] = requestContext;

		runWithPloyContext({ ctx: { waitUntil } }, () => {
			const nextRequestContext = runtimeGlobal[nextRequestContextSymbol] as
				| {
						marker?: string;
						storage?: { ready: boolean };
						get: () => {
							existing?: boolean;
							waitUntil?: (promise: Promise<unknown>) => void;
						};
				  }
				| undefined;

			expect(nextRequestContext).toBe(requestContext);
			expect(nextRequestContext?.marker).toBe("next");
			expect(nextRequestContext?.storage).toEqual({ ready: true });

			const promise = Promise.resolve();
			const context = nextRequestContext?.get();
			expect(context?.existing).toBe(true);
			context?.waitUntil?.(promise);
			expect(waitUntil).toHaveBeenCalledWith(promise);
		});
	});

	it("preserves an existing request context singleton and binds waitUntil", () => {
		const existingRequestContext = {
			marker: "existing",
			get: () => ({ existing: true }),
		};
		const { runWithPloyContext, globalThis: runtimeGlobal } =
			loadPloyContextRuntimeWithGlobals({
				[nextRequestContextSymbol]: existingRequestContext,
			});

		const receiver = {
			calls: [] as Promise<unknown>[],
			waitUntil(
				this: { calls: Promise<unknown>[] },
				promise: Promise<unknown>,
			) {
				this.calls.push(promise);
			},
		};

		runWithPloyContext({ ctx: receiver }, () => {
			const requestContext = runtimeGlobal[nextRequestContextSymbol] as
				| {
						get: () => {
							existing?: boolean;
							waitUntil?: (promise: Promise<unknown>) => void;
						};
						marker?: string;
				  }
				| undefined;

			expect(requestContext).toBe(existingRequestContext);
			expect(requestContext?.marker).toBe("existing");

			const context = requestContext?.get();
			expect(context?.existing).toBe(true);

			const promise = Promise.resolve();
			context?.waitUntil?.(promise);

			expect(receiver.calls).toEqual([promise]);
		});
	});
});

interface WorkerModuleLike {
	fetch?: (request: Request, env: unknown, ctx: unknown) => Promise<Response>;
	scheduled?: (event: unknown, env: unknown, ctx: unknown) => Promise<void>;
	message?: (event: unknown, env: unknown, ctx: unknown) => Promise<unknown>;
	timer?: (event: unknown, env: unknown, ctx: unknown) => Promise<void>;
	workflows?: Record<
		string,
		{
			handler: (context: { env: unknown; input: unknown }) => Promise<unknown>;
			onError?: (error: unknown) => Promise<void>;
		}
	>;
}

function baseWrapperConfig(overrides: Partial<WrapperConfig>): WrapperConfig {
	return {
		workerKey: "sites/project/deployment/worker.js",
		projectId: "project",
		deploymentId: "deployment",
		organizationId: "org",
		hasAI: false,
		databaseBindings: [],
		queueBindings: [],
		cacheBindings: [],
		stateBindings: [],
		fsBindings: [],
		workflowBindings: [],
		timerBindings: [],
		sandboxBindings: [],
		serviceBindings: [],
		...overrides,
	};
}

/** Stands in for the mark that the cache runtime puts on deliveries. */
const cacheCaller = new AsyncLocalStorage<true>();

function wrapperModuleExports(
	config: WrapperConfig,
	modules: {
		userWorkerModule: WorkerModuleLike;
		ployHandlers?: WorkerModuleLike;
		executeWorkflow?: (...args: unknown[]) => Promise<unknown>;
	},
): Record<
	string,
	{ fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> }
> {
	// Strip ESM imports (runtime modules and the user worker/handlers modules)
	// and swap the default export for an assignment so the generated wrapper
	// can run inside a plain VM context with the modules injected as globals.
	const source = generateWrapperCode(config)
		.split("\n")
		.filter((line) => !line.trimStart().startsWith("import "))
		.join("\n")
		.replace("export default {", "moduleExports.handler = {")
		.replaceAll(/^export const (\w+) =/gm, "moduleExports.$1 =");

	const sandbox: Record<string, unknown> = {
		moduleExports: {} as { handler?: unknown },
		userWorkerModule: modules.userWorkerModule,
		ployHandlers: modules.ployHandlers,
		withDiagnosticContext: (service: unknown) => service,
		runWithPloyContext: (_context: unknown, handler: () => Promise<Response>) =>
			handler(),
		Response,
		Request,
		Headers,
		URL,
		crypto,
		initializeDB: runInNewContext(
			DB_RUNTIME_CODE_PRODUCTION.replace(
				"export function initializeDB",
				"function initializeDB",
			) + "\ninitializeDB",
			{ AbortSignal, Error },
		),
		initializeQueue: (
			_service: unknown,
			_endpoint: string,
			deploymentHost: string,
		) => ({ deploymentHost, send: vi.fn(), sendBatch: vi.fn() }),
		initializeWorkflow: () => ({ trigger: vi.fn() }),
		initializeTimer: () => ({ set: vi.fn(), get: vi.fn(), delete: vi.fn() }),
		executeWorkflow:
			modules.executeWorkflow ??
			(async (
				_executionId: string,
				workflow: (context: {
					env: unknown;
					input: unknown;
				}) => Promise<unknown>,
				input: unknown,
				env: unknown,
			) => await workflow({ env, input })),
		initializeAI: () => ({ run: vi.fn() }),
		bindAiTokenService: () => undefined,
		currentAiToken: async () => "scoped-ai-token",
		initializeCache: () => ({}),
		runAsDelivery: (handler: () => unknown) => cacheCaller.run(true, handler),
		initializeEmail: () => ({}),
		initializeAuth: (
			_service: unknown,
			_endpoint: string,
			publicOrigin: string,
		) => ({ publicOrigin }),
		createInboundEmail: async () => ({ message: {}, result: () => ({}) }),
	};
	runInNewContext(source, sandbox);
	return sandbox.moduleExports as never;
}

function cronTriggerRequest(headers: Record<string, string> = {}): Request {
	return new Request("https://example.com/_ploy/cron/trigger", {
		method: "POST",
		headers: {
			"X-Ploy-Cron-Trigger": "true",
			"X-Ploy-Cron-Expression": "* * * * *",
			"X-Ploy-Cron-Scheduled-Time": "1700000000000",
			...headers,
		},
	});
}

describe("generateWrapperCode auth binding", () => {
	it.each([
		["https", "http://app.example.com/account", {}, "https://app.example.com"],
		["http", "http://app.test:8080/account", {}, "http://app.test:8080"],
		[
			"https",
			"http://127.0.0.1:4000/account",
			{
				"X-Ploy-Trusted-Internal": "true",
				"X-Ploy-Host": "app.example.com",
			},
			"https://app.example.com",
		],
		[
			"https",
			"http://app.example.com/account",
			{ "X-Ploy-Host": "other.example.com", "X-Forwarded-Host": "x.test" },
			"https://app.example.com",
		],
	] as const)(
		"names the origin the worker is served on (%s, %s)",
		async (publicProtocol, url, headers, publicOrigin) => {
			let seen: unknown;
			const wrapper = instantiateWrapper(
				baseWrapperConfig({
					authBinding: { databaseId: "auth-db" },
					publicProtocol,
				}),
				{
					userWorkerModule: {
						fetch: async (_request: unknown, env: unknown) => {
							seen = (env as { PLOY_AUTH: unknown }).PLOY_AUTH;
							return new Response(null, { status: 204 });
						},
					},
				},
			);
			await wrapper.fetch(new Request(url, { headers }), {}, {});
			expect(seen).toEqual({ publicOrigin });
		},
	);
});

describe("generateWrapperCode cron trigger delivery", () => {
	it("invokes the scheduled handler of a pure worker module", async () => {
		const scheduled = vi.fn().mockResolvedValue(undefined);
		const wrapper = instantiateWrapper(baseWrapperConfig({}), {
			userWorkerModule: { scheduled },
		});

		const response = await wrapper.fetch(
			cronTriggerRequest(),
			{
				vars: { PUBLIC_VALUE: "visible" },
				__ployDb: { fetch: vi.fn() },
				__ployBroker: { fetch: vi.fn() },
			},
			{},
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ success: true, noRetry: false });
		expect(scheduled).toHaveBeenCalledTimes(1);
		const [event, env] = scheduled.mock.calls[0] as [
			{ cron: string; scheduledTime: number },
			Record<string, unknown>,
		];
		expect(event.cron).toBe("* * * * *");
		expect(event.scheduledTime).toBe(1700000000000);
		expect(env).toEqual({ vars: { PUBLIC_VALUE: "visible" } });
	});

	it("prefers the handlers module scheduled handler when present", async () => {
		const handlersScheduled = vi.fn().mockResolvedValue(undefined);
		const workerScheduled = vi.fn().mockResolvedValue(undefined);
		const wrapper = instantiateWrapper(
			baseWrapperConfig({
				handlersKey: "sites/project/deployment/handlers.js",
			}),
			{
				userWorkerModule: { scheduled: workerScheduled },
				ployHandlers: { scheduled: handlersScheduled },
			},
		);

		const response = await wrapper.fetch(cronTriggerRequest(), {}, {});

		expect(response.status).toBe(200);
		expect(handlersScheduled).toHaveBeenCalledTimes(1);
		expect(workerScheduled).not.toHaveBeenCalled();
	});

	it("falls back to the worker module scheduled handler when the handlers module has none", async () => {
		const workerScheduled = vi.fn().mockResolvedValue(undefined);
		const appFetch = vi.fn();
		const wrapper = instantiateWrapper(
			baseWrapperConfig({
				handlersKey: "sites/project/deployment/handlers.js",
			}),
			{
				userWorkerModule: { scheduled: workerScheduled, fetch: appFetch },
				ployHandlers: {},
			},
		);

		const response = await wrapper.fetch(cronTriggerRequest(), {}, {});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ success: true, noRetry: false });
		expect(workerScheduled).toHaveBeenCalledTimes(1);
		expect(appFetch).not.toHaveBeenCalled();
	});

	it("never falls through to the app fetch handler when no scheduled handler exists", async () => {
		const appFetch = vi
			.fn()
			.mockResolvedValue(new Response("<!DOCTYPE html>", { status: 404 }));
		const wrapper = instantiateWrapper(
			baseWrapperConfig({
				handlersKey: "sites/project/deployment/handlers.js",
			}),
			{
				userWorkerModule: { fetch: appFetch },
				ployHandlers: {},
			},
		);

		const response = await wrapper.fetch(cronTriggerRequest(), {}, {});

		expect(response.status).toBe(500);
		const body = (await response.json()) as { success: boolean; error: string };
		expect(body.success).toBe(false);
		expect(body.error).toContain("No scheduled handler");
		expect(appFetch).not.toHaveBeenCalled();
	});

	it("rejects cron triggers without a cron expression header", async () => {
		const scheduled = vi.fn();
		const wrapper = instantiateWrapper(baseWrapperConfig({}), {
			userWorkerModule: { scheduled },
		});

		const request = new Request("https://example.com/_ploy/cron/trigger", {
			method: "POST",
			headers: { "X-Ploy-Cron-Trigger": "true" },
		});
		const response = await wrapper.fetch(request, {}, {});

		expect(response.status).toBe(400);
		expect(scheduled).not.toHaveBeenCalled();
	});

	it("reports scheduled handler failures as JSON errors", async () => {
		const scheduled = vi.fn().mockRejectedValue(new Error("tick failed"));
		const wrapper = instantiateWrapper(baseWrapperConfig({}), {
			userWorkerModule: { scheduled },
		});

		const response = await wrapper.fetch(cronTriggerRequest(), {}, {});

		expect(response.status).toBe(500);
		const body = (await response.json()) as { success: boolean; error: string };
		expect(body.success).toBe(false);
		expect(body.error).toContain("tick failed");
	});
});

describe("generateWrapperCode cache calls", () => {
	const deliveries: [string, Record<string, string>][] = [
		[
			"message",
			{ "X-Ploy-Queue-Message": "message-id", "X-Ploy-Queue-Name": "orders" },
		],
		[
			"workflow",
			{
				"X-Ploy-Workflow-Execute": "execution-id",
				"X-Ploy-Workflow-Id": "workflow-id",
				"X-Ploy-Workflow-Name": "flow",
			},
		],
		["timer", { "X-Ploy-Timer-Fire": "true", "X-Ploy-Timer-Id": "timer-id" }],
		[
			"scheduled",
			{
				"X-Ploy-Cron-Trigger": "true",
				"X-Ploy-Cron-Expression": "* * * * *",
				"X-Ploy-Cron-Scheduled-Time": "1700000000000",
			},
		],
		["email", { "X-Ploy-Email-Trigger": "true" }],
		["afterSignUp", { "X-Ploy-Auth-Hook": "afterSignUp" }],
	];

	/** Which handler ran, and whether its cache calls count as a delivery's. */
	async function call(headers: Record<string, string>, withHandlers = false) {
		const calls: [string, boolean][] = [];
		const background: Promise<unknown>[] = [];
		const record =
			(name: string, result?: unknown) =>
			async (_event: unknown, _env: unknown, ctx: unknown) => {
				await Promise.resolve();
				calls.push([name, cacheCaller.getStore() === true]);
				(
					ctx as { waitUntil?: (work: unknown) => void } | undefined
				)?.waitUntil?.(
					Promise.resolve().then(() =>
						calls.push([`${name} waitUntil`, cacheCaller.getStore() === true]),
					),
				);
				return result;
			};
		const handlers = {
			message: record("message"),
			timer: record("timer"),
			scheduled: record("scheduled"),
			email: record("email"),
			workflows: {
				flow: { handler: async () => await record("workflow")(0, 0, ctx) },
			},
			auth: {
				beforeSignUp: record("beforeSignUp"),
				afterSignUp: record("afterSignUp"),
			},
		} as unknown as WorkerModuleLike;
		const app = {
			fetch: record("fetch", new Response("page")),
		} as unknown as WorkerModuleLike;
		const ctx = {
			waitUntil: (work: Promise<unknown>) => background.push(work),
		};
		const wrapper = instantiateWrapper(
			baseWrapperConfig({
				cacheBindings: [
					{ bindingName: "CACHE", cacheId: "cache-id", cacheName: "cache" },
				],
				queueBindings: [
					{ bindingName: "QUEUE", queueId: "queue-id", queueName: "orders" },
				],
				workflowBindings: [
					{
						bindingName: "FLOW",
						workflowId: "workflow-id",
						workflowName: "flow",
					},
				],
				timerBindings: [
					{ bindingName: "TIMER", timerId: "timer-id", timerName: "timer" },
				],
				emailBinding: { bindingName: "EMAIL" },
				authBinding: { databaseId: "database-id" },
				...(withHandlers
					? { handlersKey: "sites/project/deployment/handlers.js" }
					: {}),
			}),
			withHandlers
				? { userWorkerModule: app, ployHandlers: handlers }
				: { userWorkerModule: { ...app, ...handlers } },
		);
		const response = await wrapper.fetch(
			new Request("https://example.com/", {
				method: "POST",
				headers,
				body: JSON.stringify({ payload: {}, input: {}, event: {} }),
			}),
			{ vars: {} },
			ctx,
		);
		expect(response.status).toBe(200);
		await Promise.all(background);
		return calls;
	}

	it.each(
		deliveries.flatMap(([name, headers]) =>
			[false, true].map((withHandlers) => ({ name, headers, withHandlers })),
		),
	)(
		"mark $name as a delivery (handlers module: $withHandlers)",
		async ({ name, headers, withHandlers }) => {
			expect(
				await call(
					{ ...headers, "X-Ploy-Trusted-Internal": "true" },
					withHandlers,
				),
			).toEqual([
				[name, true],
				[`${name} waitUntil`, true],
			]);
		},
	);

	it.each(deliveries)(
		"never mark a call with the headers of %s that did not come from the platform",
		async (_name, headers) => {
			const calls = await call(headers);
			expect(calls).toHaveLength(2);
			expect(calls.filter(([, isDelivery]) => isDelivery)).toEqual([]);
		},
	);

	it("leave requests, their waitUntil work and hooks a user waits for as they are", async () => {
		const trusted = { "X-Ploy-Trusted-Internal": "true" };
		for (const headers of [{}, trusted]) {
			expect(await call(headers)).toEqual([
				["fetch", false],
				["fetch waitUntil", false],
			]);
		}
		expect(
			await call({ ...trusted, "X-Ploy-Auth-Hook": "beforeSignUp" }),
		).toEqual([
			["beforeSignUp", false],
			["beforeSignUp waitUntil", false],
		]);
	});
});

describe("generateWrapperCode worker boundary", () => {
	it("passes only declared variables to user fetch and strips platform headers", async () => {
		const appFetch = vi.fn(
			async (request: Request, env: unknown) =>
				new Response(
					JSON.stringify({
						env,
						platformHeader: request.headers.get("X-Ploy-Host"),
					}),
				),
		);
		const wrapper = instantiateWrapper(baseWrapperConfig({}), {
			userWorkerModule: { fetch: appFetch },
		});

		const response = await wrapper.fetch(
			new Request("https://example.com", {
				headers: { "X-Ploy-Host": "forged.example" },
			}),
			{
				vars: { PUBLIC_VALUE: "visible" },
				__ployDb: { fetch: vi.fn() },
				__ployBroker: { fetch: vi.fn() },
				__ployInternal: { fetch: vi.fn() },
				__ployPrimary: { fetch: vi.fn() },
				__ployAi: { fetch: vi.fn() },
				__ploySandbox: { fetch: vi.fn() },
			},
			{},
		);

		expect(await response.json()).toEqual({
			env: { vars: { PUBLIC_VALUE: "visible" } },
			platformHeader: null,
		});
	});

	it("passes the same sanitized shape to queue handlers", async () => {
		const message = vi.fn().mockResolvedValue(undefined);
		const wrapper = instantiateWrapper(
			baseWrapperConfig({
				queueBindings: [
					{
						bindingName: "QUEUE",
						queueId: "queue-id",
						queueName: "orders",
					},
				],
			}),
			{ userWorkerModule: { message } },
		);

		const response = await wrapper.fetch(
			new Request("https://example.com/_ploy/queue/message", {
				method: "POST",
				headers: {
					"X-Ploy-Queue-Message": "message-id",
					"X-Ploy-Queue-Name": "orders",
				},
				body: JSON.stringify({ payload: { ok: true } }),
			}),
			{
				vars: { PUBLIC_VALUE: "visible" },
				__ployBroker: { fetch: vi.fn() },
				__ployDb: { fetch: vi.fn() },
			},
			{},
		);

		expect(response.status).toBe(200);
		const handlerEnv = message.mock.calls[0]?.[1] as Record<string, unknown>;
		expect(Object.keys(handlerEnv).sort()).toEqual(["QUEUE", "vars"]);
		expect(handlerEnv.vars).toEqual({ PUBLIC_VALUE: "visible" });
	});

	describe("queue handler results", () => {
		const deadLetterError = new Error("Invalid order");
		Object.defineProperty(deadLetterError, Symbol.for("ploy.queue.result"), {
			value: { action: "deadLetter", reason: "Invalid order" },
		});

		async function deliver(message: () => Promise<unknown>): Promise<Response> {
			const wrapper = instantiateWrapper(
				baseWrapperConfig({
					queueBindings: [
						{
							bindingName: "QUEUE",
							queueId: "queue-id",
							queueName: "orders",
						},
					],
				}),
				{ userWorkerModule: { message } },
			);
			return await wrapper.fetch(
				new Request("https://example.com/_ploy/queue/message", {
					method: "POST",
					headers: {
						"X-Ploy-Queue-Message": "message-id",
						"X-Ploy-Queue-Name": "orders",
					},
					body: JSON.stringify({ payload: {} }),
				}),
				{ __ployBroker: { fetch: vi.fn() }, __ployDb: { fetch: vi.fn() } },
				{},
			);
		}

		it("answers a returned retry with its delay", async () => {
			const response = await deliver(async () => ({
				action: "retry",
				delayMs: 5000,
				reason: "rate limited",
			}));
			expect(response.status).toBe(500);
			expect(await response.json()).toEqual({
				success: false,
				error: "rate limited",
				retryDelayMs: 5000,
			});
		});

		it("answers a dead-letter attached to a thrown error", async () => {
			const response = await deliver(async () => {
				throw deadLetterError;
			});
			expect(response.status).toBe(500);
			expect(await response.json()).toEqual({
				success: false,
				error: "Invalid order",
				deadLetter: true,
			});
		});

		it("answers a plain thrown error as before", async () => {
			const response = await deliver(async () => {
				throw new Error("upstream down");
			});
			expect(response.status).toBe(500);
			const body = (await response.json()) as Record<string, unknown>;
			expect(body.success).toBe(false);
			expect(body).not.toHaveProperty("retryDelayMs");
			expect(body).not.toHaveProperty("deadLetter");
		});
	});

	it("preserves scoped raw AI credentials in the public worker environment", async () => {
		const appFetch = vi.fn(
			async (_request: Request, env: unknown) =>
				new Response(JSON.stringify(env)),
		);
		const wrapper = instantiateWrapper(baseWrapperConfig({ hasAI: true }), {
			userWorkerModule: { fetch: appFetch },
		});

		const response = await wrapper.fetch(
			new Request("https://example.com"),
			{
				vars: {},
				__ployAi: { fetch: vi.fn() },
			},
			{},
		);
		const userEnv = (await response.json()) as Record<string, unknown>;

		expect(userEnv).toMatchObject({
			PLOY_AI_URL: "http://ai/v1",
			PLOY_AI_TOKEN: "scoped-ai-token",
			AI: expect.any(Object),
		});
		expect(userEnv).not.toHaveProperty("__ployAi");
		expect(userEnv).not.toHaveProperty("__ployAiToken");
	});

	it("keeps AI tokens out of the wrapper so the cached worker never goes stale", () => {
		const source = generateWrapperCode(baseWrapperConfig({ hasAI: true }));
		expect(source).not.toMatch(/eyJ|Bearer/);
		expect(source.indexOf("ai-credential.js")).toBeLessThan(
			source.indexOf("import userWorkerModule"),
		);
	});

	it("embeds resource scope in fixed private service URLs", () => {
		const source = generateWrapperCode(
			baseWrapperConfig({
				databaseBindings: [{ bindingName: "DB", databaseId: "database-id" }],
				queueBindings: [
					{
						bindingName: "QUEUE",
						queueId: "queue-id",
						queueName: "orders",
					},
				],
			}),
		);

		expect(source).toContain("http://db/runtime/org/database-id");
		expect(source).toContain(
			"http://broker/runtime/org/project/deployment/queue/queue-id/orders/",
		);
		expect(source).toContain(
			'initializeQueue(withDiagnosticContext(platformEnv.__ployBroker, request), "http://broker/runtime/org/project/deployment/queue/queue-id/orders/", runtimeHost)',
		);
		expect(source).not.toContain("project.example");
		expect(source).not.toContain("userEnv.__ployDb");
		expect(source).not.toContain("userEnv.__ployBroker");
		expect(source).not.toContain("userEnv.__ploy");
	});

	it("binds file storage to the handler's own fs loopback", () => {
		const fsBindings = [
			{ bindingName: "FILES", fsId: "fs-id", fsName: "uploads" },
		];
		const source = generateWrapperCode(baseWrapperConfig({ fsBindings }));
		expect(source).toContain(
			'initializeFileStorage(withDiagnosticContext(platformEnv.__ployFs, request), "http://fs/runtime/fs/fs-id/", { stringBody: false, origin: "https://" + runtimeHost })',
		);
		expect(source).not.toContain("platformEnv.__ployBroker");
		expect(source).not.toContain("userEnv.__ployFs");

		const legacy = generateWrapperCode(
			baseWrapperConfig({ fsBindings, fsStringBody: true }),
		);
		expect(legacy).toContain("{ stringBody: true,");
	});

	it("passes the dispatch of a workflow to its runtime", async () => {
		const executeWorkflow = vi.fn().mockResolvedValue("done");
		const wrapper = wrapperModuleExports(
			baseWrapperConfig({
				workflowBindings: [
					{
						bindingName: "WORKFLOW",
						workflowId: "workflow-id",
						workflowName: "orders",
					},
				],
			}),
			{
				userWorkerModule: { workflows: { orders: { handler: vi.fn() } } },
				executeWorkflow,
			},
		).handler;

		await wrapper.fetch(
			new Request("http://handler-internal/_ploy/workflow/execute", {
				method: "POST",
				headers: {
					"X-Ploy-Workflow-Execute": "execution-id",
					"X-Ploy-Workflow-Id": "workflow-id",
					"X-Ploy-Workflow-Name": "orders",
					"X-Ploy-Workflow-Dispatch": "1700000000000",
				},
				body: JSON.stringify({ input: {} }),
			}),
			{ __ployBroker: { fetch: vi.fn() } },
			{},
		);

		expect(executeWorkflow.mock.calls[0].at(-1)).toBe("1700000000000");
	});

	it("passes only scoped facades to workflow and timer handlers", async () => {
		let workflowEnv: unknown;
		const workflow = vi.fn(async (context: { env: unknown }) => {
			workflowEnv = context.env;
			return "done";
		});
		const timer = vi.fn().mockResolvedValue(undefined);
		const wrapper = instantiateWrapper(
			baseWrapperConfig({
				workflowBindings: [
					{
						bindingName: "WORKFLOW",
						workflowId: "workflow-id",
						workflowName: "orders",
					},
				],
				timerBindings: [
					{
						bindingName: "TIMER",
						timerId: "timer-id",
						timerName: "cleanup",
					},
				],
			}),
			{
				userWorkerModule: {
					timer,
					workflows: { orders: { handler: workflow } },
				},
			},
		);
		const platformEnv = {
			vars: { PUBLIC_VALUE: "visible" },
			__ployBroker: { fetch: vi.fn() },
			__ployDb: { fetch: vi.fn() },
			__ployInternal: { fetch: vi.fn() },
		};

		const workflowResponse = await wrapper.fetch(
			new Request("http://handler-internal/_ploy/workflow/execute", {
				method: "POST",
				headers: {
					"X-Ploy-Workflow-Execute": "execution-id",
					"X-Ploy-Workflow-Id": "workflow-id",
					"X-Ploy-Workflow-Name": "orders",
				},
				body: JSON.stringify({ input: { orderId: "order-id" } }),
			}),
			platformEnv,
			{},
		);
		const timerResponse = await wrapper.fetch(
			new Request("http://handler-internal/_ploy/timer/fire", {
				method: "POST",
				headers: {
					"X-Ploy-Timer-Fire": "true",
					"X-Ploy-Timer-Id": "timer-id",
					"X-Ploy-Timer-Name": "cleanup",
				},
				body: JSON.stringify({ scheduledTime: Date.now() }),
			}),
			platformEnv,
			{},
		);

		expect(workflowResponse.status).toBe(200);
		expect(timerResponse.status).toBe(200);
		expect(workflowEnv).toEqual({
			TIMER: expect.any(Object),
			WORKFLOW: expect.any(Object),
			vars: { PUBLIC_VALUE: "visible" },
		});
		const timerEnv = timer.mock.calls[0]?.[1] as Record<string, unknown>;
		expect(timerEnv).toEqual({
			TIMER: expect.any(Object),
			WORKFLOW: expect.any(Object),
			vars: { PUBLIC_VALUE: "visible" },
		});
	});

	it("hands user code the plain request URL when the edge serves http", async () => {
		const appFetch = vi.fn(
			async (request: Request) =>
				new Response(
					JSON.stringify({
						url: request.url,
						forwardedProto: request.headers.get("X-Forwarded-Proto"),
					}),
				),
		);
		const wrapper = instantiateWrapper(baseWrapperConfig({}), {
			userWorkerModule: { fetch: appFetch },
		});

		const response = await wrapper.fetch(
			new Request("http://app.example/orders?page=2"),
			{ vars: {} },
			{},
		);

		expect(await response.json()).toEqual({
			url: "http://app.example/orders?page=2",
			forwardedProto: null,
		});
	});

	it.each([
		["not URI-encoded JSON", "%E0%A4%A"],
		["not JSON", "%7Bnot-json"],
		["empty", ""],
		["an object instead of a tuple", encodeURIComponent('{"children":[]}')],
		["a tuple without parallel routes", encodeURIComponent('["",null]')],
		["over Next's size limit", "x".repeat(40_001)],
	])(
		"answers 400 without running the app when an RSC request's router state is %s",
		async (_case, header) => {
			const appFetch = vi.fn(async () => new Response("app"));
			const wrapper = instantiateWrapper(baseWrapperConfig({}), {
				userWorkerModule: { fetch: appFetch },
			});

			const response = await wrapper.fetch(
				new Request("http://app.example/api?_rsc=abc", {
					method: "POST",
					headers: { RSC: "1", "Next-Router-State-Tree": header },
				}),
				{ vars: {} },
				{},
			);

			expect(response.status).toBe(400);
			expect(appFetch).not.toHaveBeenCalled();
		},
	);

	it.each([
		[
			"a valid router state",
			{
				RSC: "1",
				"Next-Router-State-Tree": encodeURIComponent(
					JSON.stringify([
						"",
						{ children: ["__PAGE__", {}] },
						null,
						null,
						true,
					]),
				),
			},
		],
		["no router state", { RSC: "1" }],
		["a router state but no RSC header", { "Next-Router-State-Tree": "%7B" }],
	])("hands the app an RSC request with %s", async (_case, headers) => {
		const appFetch = vi.fn(async () => new Response("app"));
		const wrapper = instantiateWrapper(baseWrapperConfig({}), {
			userWorkerModule: { fetch: appFetch },
		});

		const response = await wrapper.fetch(
			new Request("http://app.example/docs", { headers }),
			{ vars: {} },
			{},
		);

		expect(response.status).toBe(200);
		expect(await response.text()).toBe("app");
	});

	it("presents the public https URL to user code when the edge terminates TLS", async () => {
		const appFetch = vi.fn(
			async (request: Request) =>
				new Response(
					JSON.stringify({
						url: request.url,
						forwardedProto: request.headers.get("X-Forwarded-Proto"),
						host: request.headers.get("Host"),
						method: request.method,
					}),
				),
		);
		const wrapper = instantiateWrapper(
			baseWrapperConfig({ publicProtocol: "https" }),
			{ userWorkerModule: { fetch: appFetch } },
		);

		const response = await wrapper.fetch(
			new Request("http://app.example/orders?page=2", {
				headers: { "X-Ploy-Host": "forged.example", Accept: "text/html" },
			}),
			{ vars: {} },
			{},
		);

		expect(await response.json()).toEqual({
			url: "https://app.example/orders?page=2",
			forwardedProto: "https",
			host: null,
			method: "GET",
		});
		const [userRequest] = appFetch.mock.calls[0] as [Request];
		expect(userRequest.headers.get("Accept")).toBe("text/html");
		expect(userRequest.headers.get("X-Ploy-Host")).toBeNull();
	});

	it("keeps the request body and headers intact while rewriting the protocol", async () => {
		const appFetch = vi.fn(
			async (request: Request) =>
				new Response(
					JSON.stringify({
						url: request.url,
						body: await request.json(),
						contentType: request.headers.get("Content-Type"),
					}),
				),
		);
		const wrapper = instantiateWrapper(
			baseWrapperConfig({ publicProtocol: "https" }),
			{ userWorkerModule: { fetch: appFetch } },
		);

		const response = await wrapper.fetch(
			new Request("http://app.example/orders", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ orderId: "order-id" }),
			}),
			{ vars: {} },
			{},
		);

		expect(await response.json()).toEqual({
			url: "https://app.example/orders",
			body: { orderId: "order-id" },
			contentType: "application/json",
		});
	});

	it("leaves an already-https request URL untouched", async () => {
		const appFetch = vi.fn(
			async (request: Request) => new Response(request.url),
		);
		const wrapper = instantiateWrapper(
			baseWrapperConfig({ publicProtocol: "https" }),
			{ userWorkerModule: { fetch: appFetch } },
		);

		const response = await wrapper.fetch(
			new Request("https://app.example/orders"),
			{ vars: {} },
			{},
		);

		expect(await response.text()).toBe("https://app.example/orders");
	});

	it("keeps the internal asset hop on plain http", async () => {
		const primaryFetch = vi.fn(
			async (request: Request) => new Response(request.url),
		);
		const appFetch = vi.fn(
			async (request: Request, env: unknown) =>
				await (env as { ASSETS: { fetch: typeof fetch } }).ASSETS.fetch(
					request as never,
				),
		);
		const wrapper = instantiateWrapper(
			baseWrapperConfig({ publicProtocol: "https", assetsBinding: "ASSETS" }),
			{ userWorkerModule: { fetch: appFetch } },
		);

		const response = await wrapper.fetch(
			new Request("http://app.example/logo.png"),
			{ vars: {}, __ployPrimary: { fetch: primaryFetch } },
			{},
		);

		expect(await response.text()).toBe("http://app.example/logo.png");
		const [assetRequest] = primaryFetch.mock.calls[0] as [Request];
		expect(assetRequest.headers.get("X-Ploy-Asset-Fetch")).toBe("deployment");
		expect(assetRequest.headers.get("X-Ploy-Host")).toBe("app.example");
	});

	it("scopes auth to the worker's exact deployment without embedding a key", () => {
		const source = generateWrapperCode(
			baseWrapperConfig({
				authBinding: { databaseId: "auth-database" },
			}),
		);

		expect(source).toContain(
			"http://internal/runtime/project/deployment/auth/",
		);
		expect(source).not.toContain("auth-database");
		expect(source).not.toContain("jwtSecret");
	});

	it("derives asynchronous delivery hosts for every request", async () => {
		const appFetch = vi.fn(
			async (_request: Request, env: unknown) =>
				new Response(
					(env as { QUEUE: { deploymentHost: string } }).QUEUE.deploymentHost,
				),
		);
		const wrapper = instantiateWrapper(
			baseWrapperConfig({
				queueBindings: [
					{
						bindingName: "QUEUE",
						queueId: "queue-id",
						queueName: "orders",
					},
				],
			}),
			{ userWorkerModule: { fetch: appFetch } },
		);
		const platformEnv = { vars: {}, __ployBroker: { fetch: vi.fn() } };

		const first = await wrapper.fetch(
			new Request("https://first.example/path"),
			platformEnv,
			{},
		);
		const second = await wrapper.fetch(
			new Request("https://second.example/path", {
				headers: { "X-Ploy-Host": "forged.example" },
			}),
			platformEnv,
			{},
		);
		const trusted = await wrapper.fetch(
			new Request("http://handler-internal/path", {
				headers: {
					"X-Ploy-Trusted-Internal": "true",
					"X-Ploy-Host": "delivery.example",
				},
			}),
			platformEnv,
			{},
		);

		expect(await first.text()).toBe("first.example");
		expect(await second.text()).toBe("second.example");
		expect(await trusted.text()).toBe("delivery.example");
	});
});

describe("web analytics routing", () => {
	const siteToken = `wa_${"e".repeat(32)}`;
	function env(
		webAnalytics: { siteToken: string; autoInject: boolean } | undefined,
		page = "<html><head></head><body>hi</body></html>",
	) {
		const internal = vi.fn(async () => new Response("{}"));
		const userFetch = vi.fn(
			async () =>
				new Response(page, {
					headers: { "Content-Type": "text/html; charset=utf-8" },
				}),
		);
		return {
			internal,
			userFetch,
			value: {
				RESPONSE_COMPRESSION: "edge",
				internal: { fetch: internal },
				loader: {
					get: () => ({ getEntrypoint: () => ({ fetch: userFetch }) }),
				},
				memoryCache: {
					read: vi.fn().mockResolvedValue({
						manifest: null,
						deployment: {
							projectId: "project",
							organizationId: "org",
							deploymentId: "deployment",
							projectKind: "dynamic",
							webAnalytics,
						},
					}),
				},
			} as never,
		};
	}

	it("injects the tracker into worker HTML only while enabled", async () => {
		const enabled = env({ siteToken, autoInject: true });
		const response = await serveModule.default.fetch(
			new Request("https://site.example/", {
				headers: { "Sec-Fetch-Dest": "document" },
			}),
			enabled.value,
			{} as never,
		);
		expect(await response.text()).toContain(
			`<script defer src="/_ploy/insights/script.js" data-ploy-site="${siteToken}"></script></head>`,
		);
		const disabled = env(undefined);
		const plain = await serveModule.default.fetch(
			new Request("https://site.example/"),
			disabled.value,
			{} as never,
		);
		expect(await plain.text()).not.toContain("_ploy/insights");
	});

	it("serves the tracker and forwards beacons with the resolved scope", async () => {
		const enabled = env({ siteToken, autoInject: false });
		const script = await serveModule.default.fetch(
			new Request("https://site.example/_ploy/insights/script.js"),
			enabled.value,
			{} as never,
		);
		expect(script.status).toBe(200);
		expect(enabled.userFetch).not.toHaveBeenCalled();
		const request = new Request("https://site.example/_ploy/insights/event", {
			method: "POST",
			headers: {
				Origin: "http://site.example",
				"User-Agent": "Mozilla/5.0 Firefox/131.0",
			},
			body: JSON.stringify({
				v: 1,
				site: siteToken,
				id: "00000000-0000-4000-8000-000000000001",
				path: "/",
				nav: "load",
			}),
		});
		Object.defineProperty(request, "cf", {
			value: { clientIp: "198.51.100.9" },
		});
		const beacon = await serveModule.default.fetch(
			request,
			enabled.value,
			{} as never,
		);
		expect(beacon.status).toBe(204);
		const [, init] = enabled.internal.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		expect(JSON.parse(init.body as string)).toMatchObject({
			projectId: "project",
			deploymentId: "deployment",
			host: "site.example",
			clientIp: "198.51.100.9",
		});
		const disabled = env(undefined);
		const missing = await serveModule.default.fetch(
			new Request("https://site.example/_ploy/insights/script.js"),
			disabled.value,
			{} as never,
		);
		expect(missing.status).toBe(404);
	});
	it("resolves the visitor IP through trusted proxies only", async () => {
		const send = async (
			peer: string,
			headers: Record<string, string>,
			cidrs?: string,
		) => {
			const enabled = env({ siteToken, autoInject: false });
			const request = new Request("https://site.example/_ploy/insights/event", {
				method: "POST",
				headers: {
					Origin: "http://site.example",
					"User-Agent": "Mozilla/5.0 Firefox/131.0",
					...headers,
				},
				body: JSON.stringify({
					v: 1,
					site: siteToken,
					id: "00000000-0000-4000-8000-000000000002",
					path: "/",
					nav: "load",
				}),
			});
			Object.defineProperty(request, "cf", { value: { clientIp: peer } });
			await serveModule.default.fetch(
				request,
				Object.assign(enabled.value as object, {
					WEB_ANALYTICS_TRUSTED_PROXY_CIDRS: cidrs,
				}) as never,
				{} as never,
			);
			const call = enabled.internal.mock.calls[0] as unknown as
				| [string, RequestInit]
				| undefined;
			return call
				? (JSON.parse(call[1].body as string) as { clientIp: string }).clientIp
				: null;
		};
		expect(await send("203.0.113.4:51234", {})).toBe("203.0.113.4");
		expect(
			await send("203.0.113.4:51234", {
				"X-Real-IP": "198.51.100.1",
				"X-Forwarded-For": "198.51.100.2",
			}),
		).toBe("203.0.113.4");
		expect(
			await send(
				"10.64.3.9:40000",
				{ "X-Real-IP": "198.51.100.1", "X-Forwarded-For": "198.51.100.2" },
				"10.64.0.0/18",
			),
		).toBe("198.51.100.1");
		expect(
			await send(
				"10.64.3.9:40000",
				{ "X-Forwarded-For": "198.51.100.2" },
				"10.64.0.0/18",
			),
		).toBeNull();
		expect(
			await send("203.0.113.4:1", { "X-Real-IP": "198.51.100.1" }, "bogus"),
		).toBeNull();
	});
});

describe("trusted deployment resolution", () => {
	it("preserves trusted correlation on platform startup failures", async () => {
		const requestId = crypto.randomUUID();
		const diagnosticFetch = vi
			.fn()
			.mockResolvedValue(new Response(null, { status: 204 }));
		const tasks: Promise<void>[] = [];
		const response = await serveModule.default.fetch(
			new Request("https://startup.example/", {
				headers: { "X-Request-Id": requestId },
			}),
			{
				PLOY_DIAGNOSTICS_ENABLED: "true",
				diagnostics: { fetch: diagnosticFetch },
				memoryCache: {
					read: vi.fn().mockResolvedValue({
						deployment: {
							projectId: "project",
							organizationId: "org",
							deploymentId: "deployment",
							projectKind: "static",
						},
					}),
				},
			} as never,
			{ waitUntil: (task: Promise<void>) => tasks.push(task) } as never,
		);
		await Promise.all(tasks);
		expect(response.status).toBe(500);
		expect(response.headers.get("X-Request-Id")).toBe(requestId);
		expect(response.headers.get("X-Ploy-Response-Source")).toBe("platform");
		const events = diagnosticFetch.mock.calls.map((call) =>
			JSON.parse(call[1].body as string),
		);
		expect(events).toContainEqual(
			expect.objectContaining({
				kind: "platform_failure",
				attemptId: response.headers.get("X-Ploy-Attempt-Id"),
				projectId: "project",
			}),
		);
	});
	it("sends visitors of a protected host to sign in before serving", async () => {
		const memoryCache = {
			read: vi.fn().mockResolvedValue({
				deployment: {
					projectId: "project",
					organizationId: "org",
					deploymentId: "deployment",
					projectKind: "static",
					accessProtection: {
						signInUrl: "https://ui.example/deployment-access",
					},
				},
			}),
		};
		const navigation = await serveModule.default.fetch(
			new Request("https://private.example/admin", {
				headers: { Accept: "text/html" },
			}),
			{ memoryCache } as never,
			{} as never,
		);
		expect(navigation.status).toBe(302);
		expect(navigation.headers.get("Location")).toMatch(
			/^https:\/\/ui\.example\/deployment-access\?project=project&/,
		);

		const api = await serveModule.default.fetch(
			new Request("https://private.example/v1/models"),
			{ memoryCache } as never,
			{} as never,
		);
		expect(api.status).toBe(401);
	});

	it.each([
		[
			"a cron run",
			{
				"X-Ploy-Trusted-Internal": "true",
				"X-Ploy-Cron-Trigger": "true",
				"X-Ploy-Cron-Expression": "* * * * *",
			},
			{},
		],
		[
			"a queue message",
			{
				"X-Ploy-Trusted-Internal": "true",
				"X-Ploy-Queue-Message": "true",
			},
			{},
		],
		[
			"a service binding call",
			{},
			{
				props: {
					targetDeploymentId: "deployment",
					callerOrganizationId: "org",
				},
			},
		],
	])(
		"never asks %s to sign in on a protected host",
		async (_, headers, ctx) => {
			const env = {
				memoryCache: {
					read: vi.fn().mockResolvedValue({
						deployment: {
							projectId: "project",
							organizationId: "org",
							deploymentId: "deployment",
							projectKind: "dynamic",
							accessProtection: {
								signInUrl: "https://ui.example/deployment-access",
							},
						},
					}),
				},
			};
			// This path answers without a worker, so a 404 from it proves that the
			// request came past the sign-in.
			const url = "https://private.example/_ploy/auth/me";
			const visitor = await serveModule.default.fetch(
				new Request(url),
				env as never,
				{} as never,
			);
			expect(visitor.status).toBe(401);

			const internal = await serveModule.default.fetch(
				new Request(url, { headers: headers as HeadersInit }),
				env as never,
				ctx as never,
			);
			expect(internal.status).toBe(404);
			expect(await internal.json()).toEqual({
				error: "Auth is not configured for this project",
			});
		},
	);

	it("serves a refreshing build page for HTML navigation", async () => {
		const response = await serveModule.default.fetch(
			new Request("https://preview.example/path?mode=preview", {
				headers: { Accept: "text/html" },
			}),
			{
				memoryCache: {
					read: vi.fn().mockResolvedValue({
						deployment: {
							projectId: "project",
							organizationId: "org",
							building: {
								buildUrl:
									"https://ui.example/dashboard/org/project/deployments/deployment?tab=build&view=logs",
							},
						},
					}),
				},
			} as never,
			{} as never,
		);

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe(
			"text/html; charset=utf-8",
		);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		const body = await response.text();
		expect(body).toContain('<meta http-equiv="refresh" content="5">');
		expect(body).toContain("Deployment is building");
		expect(body).toContain("This page will update once the build completes.");
		expect(body).toContain(
			'href="https://ui.example/dashboard/org/project/deployments/deployment?tab=build&amp;view=logs"',
		);
	});

	it("does not serve the build page to non-HTML requests", async () => {
		const response = await serveModule.default.fetch(
			new Request("https://preview.example/api/data", {
				headers: { Accept: "application/json" },
			}),
			{
				memoryCache: {
					read: vi.fn().mockResolvedValue({
						deployment: {
							projectId: "project",
							organizationId: "org",
							building: { buildUrl: "https://ui.example/build" },
						},
					}),
				},
			} as never,
			{} as never,
		);

		expect(response.status).toBe(404);
	});

	it.each([
		{ name: "missing deployment", deployment: null },
		{ name: "incomplete deployment", deployment: { projectId: "project" } },
	])("does not cache a $name response at the edge", async ({ deployment }) => {
		const response = await serveModule.default.fetch(
			new Request(
				"https://missing-deployment.example/_next/static/app.css?dpl=old",
			),
			{
				memoryCache: {
					read: vi.fn().mockResolvedValue({ deployment }),
				},
			} as never,
			{} as never,
		);

		expect(response.status).toBe(404);
		expect(await response.text()).toBe("Deployment not found");
		expect(response.headers.get("Cache-Control")).toBe("no-store");
	});

	it("never serves a host fallback for an exact internal delivery", async () => {
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		const internalFetch = vi
			.fn()
			.mockResolvedValueOnce(
				Response.json({
					projectId: "fallback-project",
					organizationId: "org",
					redirect: {
						url: "https://fallback-target.example",
						statusCode: 308,
					},
				}),
			)
			.mockRejectedValueOnce(new Error("resolver unavailable"));
		const env = {
			internal: { fetch: internalFetch },
			memoryCache: {
				read: async <TValue>(
					key: string,
					factory: (
						key: string,
					) => Promise<{ value: TValue; expiration: number }>,
				): Promise<TValue> => (await factory(key)).value,
			},
		};
		const host = "fallback-isolation.example";

		const ordinaryResponse = await serveModule.default.fetch(
			new Request(`https://${host}/`),
			env as never,
			{} as never,
		);
		const trustedResponse = await serveModule.default.fetch(
			new Request("http://handler-internal/_ploy/queue/message", {
				headers: {
					Accept: "application/json",
					"X-Ploy-Trusted-Internal": "true",
					"X-Ploy-Host": host,
					"X-Ploy-Project-Id": "exact-project",
					"X-Ploy-Deployment-Id": "exact-deployment",
				},
			}),
			env as never,
			{} as never,
		);

		expect(ordinaryResponse.status).toBe(308);
		expect(trustedResponse.status).toBe(503);
		expect(await trustedResponse.json()).toMatchObject({
			service: "internal",
		});
		expect(internalFetch).toHaveBeenCalledTimes(2);
	});
});

describe("workerd module exports", () => {
	it("keeps named exports handler-compatible", () => {
		for (const [name, value] of Object.entries(serveModule)) {
			if (name === "default") {
				continue;
			}
			// workerd accepts functions and handler objects as named exports.
			if (typeof value === "object" && value !== null) {
				expect(value, name).toMatchObject({ fetch: expect.any(Function) });
			} else {
				expect(typeof value, name).toBe("function");
			}
		}
		expect(serveModule.default).toMatchObject({ fetch: expect.any(Function) });
	});
});

describe("buildWorkerConsoleCode", () => {
	const suffix = "… [truncated]";

	function runConsoleShim(maxLogLineChars?: number) {
		const log = vi.fn();
		const stdoutWrite = vi.fn();
		const noop = () => {};
		const sandbox = {
			console: {
				log,
				info: noop,
				warn: noop,
				error: noop,
				debug: noop,
				trace: noop,
			},
			process: { stdout: { write: stdoutWrite } },
			TextEncoder,
			getPloyWorkflowLogContext: () => undefined,
		};
		const source = buildWorkerConsoleCode("trace", maxLogLineChars).replace(
			/^import .*$/m,
			"",
		);
		runInNewContext(source, sandbox);
		return {
			console: sandbox.console,
			stdout: sandbox.process.stdout,
			// Evaluate in the shim's realm so instanceof checks match.
			evaluate: (code: string): unknown => runInContext(code, sandbox),
			log,
			stdoutWrite,
		};
	}

	it("truncates long string arguments at the source", () => {
		const shim = runConsoleShim(10);
		shim.console.log("x".repeat(20));
		expect(shim.log).toHaveBeenCalledWith(
			"[__worker__]",
			"x".repeat(10) + suffix,
		);
	});

	it("shares one budget across the arguments of a call", () => {
		const shim = runConsoleShim(10);
		shim.console.log("a".repeat(6), "b".repeat(6), "c");
		expect(shim.log).toHaveBeenCalledWith(
			"[__worker__]",
			"a".repeat(6),
			"b".repeat(4) + suffix,
			suffix,
		);
	});

	it("truncates oversized Error arguments to their stack text", () => {
		const shim = runConsoleShim(10);
		shim.console.log(shim.evaluate('new Error("e".repeat(50))'));
		expect(shim.log.mock.calls[0]?.[1]).toBe("Error: eee" + suffix);
	});

	it.each([10_000, 0])(
		"logs Error arguments as their stack text (limit %i)",
		(maxLogLineChars) => {
			const shim = runConsoleShim(maxLogLineChars);
			const error = shim.evaluate(
				'(function chargeCard() { return new TypeError("declined"); })()',
			) as Error;
			shim.console.log("Checkout failed:", error);
			const logged = shim.log.mock.calls[0]?.[2];
			expect(logged).toBe(error.stack);
			expect(logged).toMatch(/^TypeError: declined\n\s+at chargeCard/);
		},
	);

	it.each([
		["throws", "{ get() { throw new Error('no stack'); } }", null],
		["is not a string", "{ value: 42 }", "Error: declined"],
	])(
		"logs an Error whose stack %s without failing",
		(_label, descriptor, expected) => {
			const shim = runConsoleShim(10_000);
			const error = shim.evaluate(
				`(() => { const e = new Error("declined"); Object.defineProperty(e, "stack", ${descriptor}); return e; })()`,
			);
			expect(() => shim.console.log(error)).not.toThrow();
			expect(shim.log.mock.calls[0]?.[1]).toBe(expected ?? error);
		},
	);

	it("does not split a surrogate pair", () => {
		const shim = runConsoleShim(3);
		shim.console.log("ab😀cd");
		expect(shim.log).toHaveBeenCalledWith("[__worker__]", "ab" + suffix);
	});

	it("passes plain objects through", () => {
		const shim = runConsoleShim(10);
		const payload = { data: "y".repeat(50) };
		shim.console.log(payload);
		expect(shim.log).toHaveBeenCalledWith("[__worker__]", payload);
	});

	it("keeps long strings intact when the limit is 0", () => {
		const shim = runConsoleShim(0);
		shim.console.log("x".repeat(20));
		expect(shim.log).toHaveBeenCalledWith("[__worker__]", "x".repeat(20));
	});

	it("truncates raw stdout string writes", () => {
		const shim = runConsoleShim(10);
		shim.stdout.write("z".repeat(20));
		expect(shim.stdoutWrite).toHaveBeenCalledWith(
			"[__worker__] " + "z".repeat(10) + suffix,
			undefined,
			undefined,
		);
	});

	it("truncates raw stdout byte writes", () => {
		const shim = runConsoleShim(10);
		shim.stdout.write(shim.evaluate("new Uint8Array(20).fill(122)"));
		const written = shim.stdoutWrite.mock.calls[0]?.[0] as Uint8Array;
		expect(new TextDecoder().decode(written)).toBe("z".repeat(10) + suffix);
	});

	it("defaults to MAX_LOG_FIELD_CHARS", () => {
		const shim = runConsoleShim();
		shim.console.log("x".repeat(MAX_LOG_FIELD_CHARS + 1));
		expect(shim.log.mock.calls[0]?.[1]).toHaveLength(
			MAX_LOG_FIELD_CHARS + suffix.length,
		);
	});
});

describe("managed service correlation", () => {
	it("captures private context before customer mutations and overwrites forged headers", async () => {
		const source = PLOY_CONTEXT_RUNTIME_CODE.replace(
			'import { AsyncLocalStorage } from "node:async_hooks";\n',
			"",
		).replaceAll("export function ", "function ");
		const wrap = runInNewContext(`${source}\nwithDiagnosticContext`, {
			AsyncLocalStorage: FakeAsyncLocalStorage,
			Headers,
			Request,
		}) as (
			service: { fetch: typeof fetch },
			request: Request,
		) => { fetch: typeof fetch };
		const original = new Request("https://fixture.invalid", {
			headers: {
				"X-Request-Id": "canonical",
				"X-Ploy-Attempt-Id": "private-attempt",
			},
		});
		const fetchMock = vi.fn().mockResolvedValue(new Response("ok"));
		const service = wrap({ fetch: fetchMock }, original);
		original.headers.set("X-Request-Id", "mutated");
		await service.fetch("http://db/", {
			headers: { "X-Request-Id": "forged", "X-Ploy-Attempt-Id": "forged" },
		});
		const headers = new Headers(fetchMock.mock.calls[0][1].headers);
		expect(headers.get("X-Request-Id")).toBe("canonical");
		expect(headers.get("X-Ploy-Attempt-Id")).toBe("private-attempt");
	});
});

describe("generated wrapper request correlation", () => {
	it("closes over DB correlation even when customer code changes its headers and catches the failure", async () => {
		const requestId = "2e8f321b-a51f-409d-a7f4-9f39c43bfc92";
		const dbFetch = vi.fn(async (_url: string, init: RequestInit) => {
			expect(new Headers(init.headers).get("X-Request-Id")).toBe(requestId);
			expect(new Headers(init.headers).get("X-Trace-Id")).toBe("client-trace");
			throw new Error("database connection reset");
		});
		const wrapper = instantiateWrapper(
			baseWrapperConfig({
				databaseBindings: [{ bindingName: "DB", databaseId: "db" }],
			}),
			{
				userWorkerModule: {
					fetch: async (request, environment) => {
						request.headers.set("X-Request-Id", "customer-forged");
						const env = environment as {
							DB: {
								prepare: (query: string) => { run: () => Promise<unknown> };
							};
						};
						expect(environment).not.toHaveProperty("__ployDb");
						try {
							await env.DB.prepare("SELECT 1").run();
						} catch {
							return new Response("recovered");
						}
						throw new Error("expected fixture DB failure");
					},
				},
			},
		);
		const response = await wrapper.fetch(
			new Request("https://example.test", {
				headers: { "X-Request-Id": requestId, "X-Trace-Id": "client-trace" },
			}),
			{ vars: {}, __ployDb: { fetch: dbFetch } },
			{},
		);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("recovered");
		expect(dbFetch).toHaveBeenCalledTimes(1);
	});
});

describe("request timing", () => {
	const env = () => ({
		memoryCache: {
			read: vi.fn().mockResolvedValue({
				deployment: {
					projectId: "project",
					organizationId: "org",
					building: { buildUrl: "https://ui.example/build" },
				},
			}),
		},
	});

	it("adds Server-Timing when the client opts in", async () => {
		const response = await serveModule.default.fetch(
			new Request("https://timed.example/", {
				headers: { "Ploy-Timing": "1" },
			}),
			{ ...env(), PLOY_TIMING_SAMPLE_RATE: "0" } as never,
			{} as never,
		);

		expect(response.headers.get("Server-Timing")).toMatch(
			/^ploy-resolve;dur=\d+\.\d;desc=hit, ploy-handler;dur=\d+\.\d$/,
		);
	});

	it("omits Server-Timing for unsampled requests", async () => {
		const response = await serveModule.default.fetch(
			new Request("https://untimed.example/"),
			{ ...env(), PLOY_TIMING_SAMPLE_RATE: "0" } as never,
			{} as never,
		);

		expect(response.headers.has("Server-Timing")).toBe(false);
	});
});
describe("Next.js static cache scoped assets", () => {
	it("preserves OpenNext's private cache URL and pins the internal asset fetch", async () => {
		const url =
			"http://assets.local/cdn-cgi/_next_cache/build-id/route-cache/APP_PAGE/hash/$/cached.cache";
		const primaryFetch = vi.fn(
			async (request: Request) => new Response(request.url),
		);
		const wrapper = instantiateWrapper(
			baseWrapperConfig({ publicProtocol: "https", assetsBinding: "ASSETS" }),
			{
				userWorkerModule: {
					fetch: async (_request: Request, env: unknown) =>
						await (env as { ASSETS: { fetch: typeof fetch } }).ASSETS.fetch(
							url,
						),
				},
			},
		);
		const response = await wrapper.fetch(
			new Request("https://app.example/cached"),
			{ vars: {}, __ployPrimary: { fetch: primaryFetch } },
			{},
		);
		expect(await response.text()).toBe(url);
		const [request] = primaryFetch.mock.calls[0] as [Request];
		expect(request.headers.get("X-Ploy-Asset-Fetch")).toBe("deployment");
		expect(request.headers.get("X-Ploy-Host")).toBe("app.example");
	});
});
describe("private Next.js cache asset lookup", () => {
	it("reads extensionless fetch-cache keys literally, without HTML fallback", async () => {
		const path = "/cdn-cgi/_next_cache/__fetch/build-id/fetch-key";
		const getObjectResponse = vi.fn(async (key: string) =>
			key.endsWith("fetch-key") ? Response.json({ data: "cached" }) : null,
		);
		const response = await serveModule.tryServeDynamicAsset(
			{ getObjectResponse } as never,
			"deployment/",
			path,
			new Request(`http://assets.local${path}`),
			{
				version: 1,
				assets: {
					binding: "ASSETS",
					notFoundHandling: "single-page-application",
				},
			},
		);
		expect(response?.status).toBe(200);
		expect(await response?.json()).toEqual({ data: "cached" });
		expect(getObjectResponse.mock.calls).toEqual([
			[`deployment/assets${path}`],
		]);
	});
});
describe("public Next.js cache isolation", () => {
	it.each([
		"/cdn-cgi/_next_cache/build-id/index.cache",
		"/cdn-cgi/%5Fnext_cache/__fetch/build-id/key",
		"/prefix%2F..%2Fcdn-cgi/_next_cache/build-id/index.cache",
	])(
		"denies public payload requests even with a forged asset header: %s",
		async (path) => {
			const memoryRead = vi
				.fn()
				.mockResolvedValueOnce({
					deployment: {
						projectId: "project",
						organizationId: "org",
						deploymentId: "deployment",
						projectKind: "dynamic",
					},
				})
				.mockResolvedValueOnce({
					manifest: { version: 1, assets: { binding: "ASSETS" } },
				});
			const response = await serveModule.default.fetch(
				new Request(`https://app.example${path}`, {
					headers: { "X-Ploy-Asset-Fetch": "deployment" },
				}),
				{ memoryCache: { read: memoryRead } } as never,
				{} as never,
			);
			expect(response.status).toBe(404);
			expect(await response.text()).toBe("Not Found");
		},
	);
});

describe("ASSETS binding host isolation", () => {
	it("refuses an asset fetch for another project's host", async () => {
		const memoryRead = vi.fn().mockResolvedValueOnce({
			deployment: {
				projectId: "victim-project",
				organizationId: "victim-org",
				deploymentId: "victim-deployment",
				projectKind: "dynamic",
				accessProtection: { signInUrl: "https://ploy.example/sign-in" },
			},
		});
		const response = await serveModule.default.fetch(
			new Request("http://handler-internal/private/report?dpl=!", {
				headers: {
					"X-Ploy-Trusted-Internal": "true",
					"X-Ploy-Host": "victim.example",
					"X-Ploy-Asset-Fetch": "attacker-deployment",
					"X-Ploy-Asset-Project": "attacker-project",
				},
			}),
			{ memoryCache: { read: memoryRead } } as never,
			{} as never,
		);
		expect(response.status).toBe(404);
		expect(await response.text()).toBe("Deployment not found");
		expect(memoryRead).toHaveBeenCalledTimes(1);
	});
});

describe("aiCredentialRuntimeCode", () => {
	const HALF_LIFE = 30 * 60 * 1000;

	function loadCredentialModule(now: { value: number }) {
		const outbound = vi.fn(
			async (request: Request) =>
				new Response(
					JSON.stringify({
						authorization: request.headers.get("authorization"),
						apiKey: request.headers.get("x-api-key"),
					}),
				),
		);
		const tokens = ["fresh-1", "fresh-2"];
		const tokenService = {
			fetch: vi.fn(async () =>
				Response.json({
					token: tokens.shift(),
					refreshAt: now.value + HALF_LIFE,
				}),
			),
		};
		const context: Record<string, unknown> = {
			Date: { now: () => now.value },
			Request,
			Response,
			Headers,
			Set,
			process: { env: { PLOY_AI_TOKEN: "load-token" } },
			moduleExports: {},
		};
		context.globalThis = context;
		context.fetch = async (input: RequestInfo, init?: RequestInit) =>
			await outbound(new Request(input, init));
		const source = aiCredentialRuntimeCode({
			token: "load-token",
			refreshAt: now.value + HALF_LIFE,
		}).replace(/^export /gm, "");
		runInNewContext(
			`${source}\nmoduleExports.bindAiTokenService = bindAiTokenService;\nmoduleExports.currentAiToken = currentAiToken;`,
			context,
		);
		const exports = context.moduleExports as {
			bindAiTokenService: (service: unknown) => void;
			currentAiToken: () => Promise<string>;
		};
		return {
			...exports,
			context,
			tokenService,
			fetch: context.fetch as typeof fetch,
		};
	}

	it("keeps the load token for half its lifetime, then refreshes once", async () => {
		const now = { value: 1_000 };
		const runtime = loadCredentialModule(now);
		runtime.bindAiTokenService(runtime.tokenService);

		expect(await runtime.currentAiToken()).toBe("load-token");
		now.value += HALF_LIFE - 1;
		expect(await runtime.currentAiToken()).toBe("load-token");
		expect(runtime.tokenService.fetch).not.toHaveBeenCalled();

		now.value += 1;
		const [first, second] = await Promise.all([
			runtime.currentAiToken(),
			runtime.currentAiToken(),
		]);
		expect([first, second]).toEqual(["fresh-1", "fresh-1"]);
		expect(runtime.tokenService.fetch).toHaveBeenCalledTimes(1);
		expect(
			(runtime.context.process as { env: Record<string, string> }).env
				.PLOY_AI_TOKEN,
		).toBe("fresh-1");
	});

	it("keeps the current token when the refresh fails", async () => {
		const now = { value: 0 };
		const runtime = loadCredentialModule(now);
		runtime.bindAiTokenService({
			fetch: vi.fn(async () => new Response("down", { status: 503 })),
		});
		now.value += HALF_LIFE;
		expect(await runtime.currentAiToken()).toBe("load-token");
	});

	it("swaps a token captured at module scope on AI fetches only", async () => {
		const now = { value: 0 };
		const runtime = loadCredentialModule(now);
		runtime.bindAiTokenService(runtime.tokenService);
		now.value += HALF_LIFE;

		const viaBearer = await runtime.fetch("http://ai/v1/chat/completions", {
			method: "POST",
			headers: { Authorization: "Bearer load-token" },
			body: "{}",
		});
		expect(await viaBearer.json()).toEqual({
			authorization: "Bearer fresh-1",
			apiKey: null,
		});

		const viaApiKey = await runtime.fetch(
			new Request("http://ai/v1/messages", {
				method: "POST",
				headers: { "x-api-key": "load-token" },
			}),
		);
		expect(await viaApiKey.json()).toEqual({
			authorization: null,
			apiKey: "fresh-1",
		});

		const delegated = await runtime.fetch("http://ai/v1/chat/completions", {
			headers: { Authorization: "Bearer task-token" },
		});
		expect(await delegated.json()).toMatchObject({
			authorization: "Bearer task-token",
		});

		const external = await runtime.fetch("https://example.com/", {
			headers: { Authorization: "Bearer load-token" },
		});
		expect(await external.json()).toMatchObject({
			authorization: "Bearer load-token",
		});
	});
});

function instantiateWrapper(
	config: WrapperConfig,
	modules: {
		userWorkerModule: WorkerModuleLike;
		ployHandlers?: WorkerModuleLike;
	},
): {
	fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response>;
} {
	return wrapperModuleExports(config, modules).handler;
}

describe("build preflight", () => {
	const target = { projectId: "project", deploymentId: "deployment" };

	function preflightRequest(body: unknown = target): Request {
		return new Request("http://handler-preflight/preflight", {
			method: "POST",
			body: JSON.stringify(body),
		});
	}

	function preflightEnv(start: (factory: () => Promise<unknown>) => unknown) {
		const getEntrypoint = vi.fn((_name?: string) => ({
			fetch: async () => {
				await start(factory);
				return new Response(null, { status: 204 });
			},
		}));
		let factory: () => Promise<unknown> = async () => undefined;
		const loader = {
			get: vi.fn((_id: string | null, load: () => Promise<unknown>) => {
				factory = load;
				return { getEntrypoint };
			}),
		};
		const internal = vi.fn(async (_url: string) =>
			Response.json({
				...target,
				projectKind: "dynamic",
				organizationId: "org",
				environmentVariables: { API_URL: "https://api.example" },
			}),
		);
		const s3 = vi.fn(async (url: string | Request) =>
			String(url).endsWith("/sites/project/deployment/index.js")
				? new Response("export default {};")
				: new Response("<Error><Code>NoSuchKey</Code></Error>", {
						status: 404,
					}),
		);
		const memoryCache = { read: vi.fn() };
		return {
			getEntrypoint,
			loader,
			internal,
			memoryCache,
			env: {
				loader,
				internal: { fetch: internal },
				s3: { fetch: s3 },
				memoryCache,
				outbound: {},
				tail: {},
				S3_BUCKET: "ploy",
				S3_ENDPOINT: "http://s3.local",
				S3_REGION: "us-east-1",
				S3_ACCESS_KEY_ID: "key",
				S3_SECRET_ACCESS_KEY: "secret",
				WORKER_STARTUP_CPU_LIMIT_MS: "750",
			} as never,
			ctx: {
				exports: {
					PloyScopedService: vi.fn(),
					PloyAiTokenService: vi.fn(),
					PloyDeploymentService: vi.fn(),
				},
			} as never,
		};
	}

	it("gives every wrapper an entrypoint that starts the worker without running its handlers", async () => {
		const userFetch = vi.fn();
		const exported = wrapperModuleExports(baseWrapperConfig({}), {
			userWorkerModule: { fetch: userFetch },
		});

		const response = await exported.PloyPreflight.fetch(
			new Request("http://preflight/"),
			{},
			{},
		);

		expect(response.status).toBe(204);
		expect(userFetch).not.toHaveBeenCalled();
	});

	it("loads the deployment uncached, like serving does, and starts it", async () => {
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		let config: Record<string, unknown> | undefined;
		const preflight = preflightEnv(async (factory) => {
			config = (await factory()) as Record<string, unknown>;
		});

		const response = await serveModule.PloyPreflightService.fetch(
			preflightRequest(),
			preflight.env,
			preflight.ctx,
		);

		expect(await response.json()).toEqual({ outcome: "started" });
		expect(response.status).toBe(200);
		expect(preflight.internal).toHaveBeenCalledWith(
			"http://internal/deployment-resolver/preflight/project/deployment",
			expect.anything(),
		);
		expect(preflight.loader.get).toHaveBeenCalledWith(
			null,
			expect.any(Function),
		);
		expect(preflight.getEntrypoint).toHaveBeenCalledWith("PloyPreflight");
		expect(preflight.memoryCache.read).not.toHaveBeenCalled();
		expect(config).toMatchObject({
			mainModule: "__ploy_wrapper.js",
			limits: { startupCpuMs: 750 },
			env: { vars: { API_URL: "https://api.example" } },
			tails: [],
		});
		const modules = config?.modules as Record<string, { js?: string }>;
		expect(modules["__ploy_runtime/env-inject.js"]?.js).toContain("API_URL");
		expect(modules["__ploy_wrapper.js"]?.js).toContain(
			"export const PloyPreflight",
		);
	});

	it("reports a worker that throws while starting", async () => {
		const preflight = preflightEnv(() => {
			throw new Error(
				"Failed to start Worker:\nUncaught Error: boom\n  at index.js:1:7",
			);
		});

		const response = await serveModule.PloyPreflightService.fetch(
			preflightRequest(),
			preflight.env,
			preflight.ctx,
		);

		expect(response.status).toBe(422);
		expect(await response.json()).toEqual({
			outcome: "startup_failed",
			error: "Failed to start Worker:\nUncaught Error: boom\n  at index.js:1:7",
		});
	});

	it("names the startup CPU limit a worker ran into", async () => {
		const preflight = preflightEnv(() => {
			throw new Error("Worker exceeded CPU time limit during startup.");
		});

		const response = await serveModule.PloyPreflightService.fetch(
			preflightRequest(),
			preflight.env,
			preflight.ctx,
		);

		expect(response.status).toBe(422);
		expect(((await response.json()) as { error: string }).error).toContain(
			"startup CPU time limit of 750 ms",
		);
	});

	it("names the memory limit a worker ran into while starting", async () => {
		const preflight = preflightEnv(() => {
			throw new Error("Worker exceeded memory limit.");
		});

		const response = await serveModule.PloyPreflightService.fetch(
			preflightRequest(),
			preflight.env,
			preflight.ctx,
		);

		expect(response.status).toBe(422);
		expect(((await response.json()) as { error: string }).error).toBe(
			"Worker used more memory than its limit running top-level code and was stopped. Defer heavy initialization until a request needs it.",
		);
	});
});

describe("Next.js ISR cache wiring", () => {
	const ownCacheEndpoint =
		"http://broker/runtime/org/project/deployment/nextjs-cache/project/isr/";
	const isrLines = (source: string) =>
		source
			.split("\n")
			.filter(
				(line) =>
					line.includes("nextjs-cache-runtime.js") ||
					line.includes("initializeNextjsCache(") ||
					line.includes("__ployNextCache") ||
					line.includes("WORKER_SELF_REFERENCE"),
			);
	const plainUserFetch =
		"return await userWorkerModule.fetch(userRequest, userEnv, ctx);";
	const isrUserFetch =
		"return applyNextjsCacheHeaders(await settleNextjsCacheRevalidations(await userWorkerModule.fetch(userRequest, userEnv, ctx), __ployNextCacheObserver), userRequest, __ployNextCacheObserver);";
	// The calls into cron, queue, workflow and timer handlers.
	const handlerCall =
		/\.(scheduled|message|timer)\(event, userEnv, ctx\)|executeWorkflow\(workflowExecutionId/;

	// Each snapshot is the wrapper as generated before the ISR cache existed
	// (on feat/nextjs-isr-plan). An intended change to the non-ISR wrapper
	// updates them with `vitest -u`, which shows the change as a reviewable
	// diff.
	const snapshotPath = (name: string) =>
		`__snapshots__/wrapper-${name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-")}.snap`;

	const configs: [string, WrapperConfig][] = [
		["bare worker", baseWrapperConfig({})],
		[
			"worker with bindings",
			baseWrapperConfig({
				queueBindings: [
					{ bindingName: "QUEUE", queueId: "queue-id", queueName: "orders" },
				],
				cacheBindings: [
					{ bindingName: "CACHE", cacheId: "cache-id", cacheName: "pages" },
				],
				environmentVariables: { API_URL: "https://api.example" },
			}),
		],
		[
			"Next.js app with handlers over https",
			baseWrapperConfig({
				handlersKey: "sites/project/deployment/handlers.js",
				assetsBinding: "ASSETS",
				publicProtocol: "https",
			}),
		],
	];

	it.each(configs)(
		"leaves the %s wrapper byte-identical unless the deployment opted in",
		async (name, config) => {
			const plain = generateWrapperCode(config);
			await expect(plain).toMatchFileSnapshot(snapshotPath(name));
			expect(generateWrapperCode({ ...config, nextjsCache: false })).toBe(
				plain,
			);
			expect(plain).not.toMatch(/nextjs-cache|__ployNext|__PLOY_NEXT_CACHE/);

			// Opting in only adds the import, the observer, the facade,
			// WORKER_SELF_REFERENCE and handler context definitions, labels the
			// user response and runs each handler call inside the context.
			const isr = generateWrapperCode({ ...config, nextjsCache: true });
			const added = isrLines(isr);
			const plainHandlerCalls = plain
				.split("\n")
				.filter((line) => handlerCall.test(line));
			const wrappedHandlerCalls = added.filter((line) =>
				handlerCall.test(line),
			);
			expect(plainHandlerCalls.length).toBeGreaterThan(0);
			expect(wrappedHandlerCalls).toHaveLength(plainHandlerCalls.length);
			for (const line of wrappedHandlerCalls) {
				expect(line).toContain(
					"runWithPloyContext(__ployNextCacheHandlerContext, () => ",
				);
			}
			expect(added).toHaveLength(7 + plainHandlerCalls.length);
			expect(added.map((line) => line.trim())).toContain(isrUserFetch);
			const withoutBlankLines = (lines: string[]) =>
				lines.filter((line) => line.trim() !== "").join("\n");
			expect(
				withoutBlankLines(
					isr.split("\n").filter((line) => !added.includes(line)),
				),
			).toBe(
				withoutBlankLines(
					plain
						.split("\n")
						.filter(
							(line) =>
								line.trim() !== plainUserFetch &&
								!plainHandlerCalls.includes(line),
						),
				),
			);
		},
	);

	describe("handler context", () => {
		const PLOY_CONTEXT = Symbol.for("__ploy-context__");
		const handlerBindings = {
			queueBindings: [
				{ bindingName: "QUEUE", queueId: "queue-id", queueName: "orders" },
			],
			workflowBindings: [
				{
					bindingName: "WORKFLOW",
					workflowId: "workflow-id",
					workflowName: "orders",
				},
			],
			timerBindings: [
				{ bindingName: "TIMER", timerId: "timer-id", timerName: "cleanup" },
			],
		};
		interface Seen {
			kind: string;
			env: unknown;
			ctx?: unknown;
			context: unknown;
		}

		// The real context runtime (with a synchronous ALS stand-in), so a
		// handler reads the context the way @meetploy/nextjs does: through
		// the global symbol, at the start of its call.
		function loadHandlers(nextjsCache: boolean) {
			const runtime = loadPloyContextRuntime();
			const runWithPloyContext = vi.fn(runtime.runWithPloyContext);
			const seen: Seen[] = [];
			const record =
				(kind: string) =>
				async (_event: unknown, env: unknown, ctx: unknown) => {
					seen.push({
						kind,
						env,
						ctx,
						context: runtime.globalThis[PLOY_CONTEXT],
					});
				};
			const userWorkerModule: WorkerModuleLike = {
				fetch: async () => new Response("ok"),
				scheduled: record("scheduled"),
				message: record("message"),
				timer: record("timer"),
				workflows: {
					orders: {
						handler: async ({ env }) => {
							seen.push({
								kind: "workflow",
								env,
								context: runtime.globalThis[PLOY_CONTEXT],
							});
							return "done";
						},
					},
				},
			};
			const source = generateWrapperCode(
				baseWrapperConfig({ ...handlerBindings, nextjsCache }),
			)
				.split("\n")
				.filter((line) => !line.trimStart().startsWith("import "))
				.join("\n")
				.replace("export default {", "moduleExports.handler = {")
				.replaceAll(/^export const (\w+) =/gm, "moduleExports.$1 =");
			const nextjsCacheRuntime = runInNewContext(
				`${NEXTJS_CACHE_RUNTIME_CODE.replaceAll("export function ", "function ")}\n({ initializeNextjsCache, createNextjsCacheObserver, createWorkerSelfReference, applyNextjsCacheHeaders });`,
				{
					AbortController,
					Headers,
					Request,
					Response,
					URL,
					clearTimeout,
					console,
					setTimeout,
				},
			) as Record<string, unknown>;
			const sandbox: Record<string, unknown> = {
				moduleExports: {},
				userWorkerModule,
				withDiagnosticContext: (service: unknown) => service,
				runWithPloyContext,
				...nextjsCacheRuntime,
				initializeQueue: () => ({ send: vi.fn() }),
				initializeWorkflow: () => ({ trigger: vi.fn() }),
				initializeTimer: () => ({ set: vi.fn() }),
				executeWorkflow: async (
					_executionId: string,
					workflow: (context: {
						env: unknown;
						input: unknown;
					}) => Promise<unknown>,
					input: unknown,
					env: unknown,
				) => await workflow({ env, input }),
				Response,
				Request,
				Headers,
				URL,
				crypto,
			};
			runInNewContext(source, sandbox);
			const handler = (
				sandbox.moduleExports as {
					handler: {
						fetch: (
							request: Request,
							env: unknown,
							ctx: unknown,
						) => Promise<Response>;
					};
				}
			).handler;
			const platformEnv = {
				vars: {},
				__ployBroker: { fetch: vi.fn() },
				__ployNextCache: { fetch: vi.fn() },
				__ployNextSelf: { fetch: vi.fn() },
			};
			const ctx = { waitUntil: vi.fn() };
			const deliver = async (headers: Record<string, string>, body?: unknown) =>
				await handler.fetch(
					new Request("http://handler-internal/_ploy/deliver", {
						method: "POST",
						headers,
						body: body === undefined ? undefined : JSON.stringify(body),
					}),
					platformEnv,
					ctx,
				);
			const deliverAll = async () => {
				const responses = [
					await deliver({
						"X-Ploy-Cron-Trigger": "true",
						"X-Ploy-Cron-Expression": "* * * * *",
					}),
					await deliver(
						{
							"X-Ploy-Queue-Message": "message-id",
							"X-Ploy-Queue-Name": "orders",
						},
						{ payload: { ok: true } },
					),
					await deliver(
						{
							"X-Ploy-Workflow-Execute": "execution-id",
							"X-Ploy-Workflow-Id": "workflow-id",
							"X-Ploy-Workflow-Name": "orders",
						},
						{ input: {} },
					),
					await deliver(
						{ "X-Ploy-Timer-Fire": "true", "X-Ploy-Timer-Id": "timer-id" },
						{ scheduledTime: 1 },
					),
				];
				return responses.map((response) => response.status);
			};
			return { deliverAll, runWithPloyContext, seen, ctx };
		}

		it("runs cron, queue, workflow and timer handlers inside the Ploy context under isr", async () => {
			const { deliverAll, runWithPloyContext, seen, ctx } = loadHandlers(true);
			expect(await deliverAll()).toEqual([200, 200, 200, 200]);
			expect(seen.map((entry) => entry.kind)).toEqual([
				"scheduled",
				"message",
				"workflow",
				"timer",
			]);
			expect(runWithPloyContext).toHaveBeenCalledTimes(4);
			for (const entry of seen) {
				const context = entry.context as {
					env: Record<string, unknown>;
					ctx: unknown;
				};
				// getPloyContext().env is the env the handler was given, with the
				// non-enumerable facade revalidateTag writes through.
				expect(context.env, entry.kind).toBe(entry.env);
				expect(context.ctx, entry.kind).toBe(ctx);
				expect(context.env[NEXTJS_CACHE_FACADE_NAME], entry.kind).toBeDefined();
				expect(Object.keys(context.env), entry.kind).not.toContain(
					NEXTJS_CACHE_FACADE_NAME,
				);
			}
		});

		it("leaves handler calls of every other deployment outside the context, as before", async () => {
			const { deliverAll, runWithPloyContext, seen } = loadHandlers(false);
			expect(await deliverAll()).toEqual([200, 200, 200, 200]);
			expect(seen).toHaveLength(4);
			expect(runWithPloyContext).not.toHaveBeenCalled();
			for (const entry of seen) {
				expect(entry.context, entry.kind).toBeUndefined();
				expect(
					(entry.env as Record<string, unknown>)[NEXTJS_CACHE_FACADE_NAME],
				).toBeUndefined();
			}
		});
	});

	function instantiateIsrWrapper(
		userWorkerModule: WorkerModuleLike,
		nextjsCache = true,
	) {
		const source = generateWrapperCode(baseWrapperConfig({ nextjsCache }))
			.split("\n")
			.filter((line) => !line.trimStart().startsWith("import "))
			.join("\n")
			.replace("export default {", "moduleExports.handler = {")
			.replaceAll(/^export const (\w+) =/gm, "moduleExports.$1 =");
		const nextjsCacheRuntime = runInNewContext(
			`${NEXTJS_CACHE_RUNTIME_CODE.replaceAll("export function ", "function ")}\n({ initializeNextjsCache, createNextjsCacheObserver, createWorkerSelfReference, applyNextjsCacheHeaders, settleNextjsCacheRevalidations });`,
			{
				AbortController,
				Headers,
				Request,
				Response,
				URL,
				clearTimeout,
				console,
				setTimeout,
			},
		) as Record<string, unknown>;
		const sandbox: Record<string, unknown> = {
			moduleExports: {},
			userWorkerModule,
			withDiagnosticContext: (service: unknown) => service,
			runWithPloyContext: (_context: unknown, handler: () => unknown) =>
				handler(),
			...nextjsCacheRuntime,
			Response,
			Request,
			Headers,
			URL,
			crypto,
		};
		runInNewContext(source, sandbox);
		return (
			sandbox.moduleExports as {
				handler: {
					fetch: (
						request: Request,
						env: unknown,
						ctx: unknown,
					) => Promise<Response>;
				};
			}
		).handler;
	}

	it.each([
		["an unreachable broker", null, 503],
		["an open circuit", { success: false, error: "circuit_open" }, 503],
		[
			"a tag write that was not stored",
			{ success: true, stored: false, reason: "quota" },
			503,
		],
		[
			"a degraded project-stale write",
			{
				success: true,
				stored: false,
				degraded: "project-stale",
				reason: "tag_count",
			},
			200,
		],
		["a stored tag write", { success: true, stored: true }, 200],
	])(
		"labels a request whose revalidateTag met %s with the right status",
		async (_name, reply, status) => {
			const error = vi.spyOn(console, "error").mockImplementation(() => {});
			const wrapper = instantiateIsrWrapper({
				fetch: async (_request: Request, env: unknown) => {
					const facade = (env as Record<string, unknown>)[
						NEXTJS_CACHE_FACADE_NAME
					] as { tags: { revalidate: (tags: string[]) => Promise<boolean> } };
					// Like Next.js: the tag write runs after the handler returned.
					void facade.tags.revalidate(["prices"]);
					return Response.json({ revalidated: true });
				},
			});
			const platformEnv = {
				__ployNextCache: {
					fetch: vi.fn(async () => {
						if (reply === null) {
							throw new Error("broker down");
						}
						return Response.json(reply);
					}),
				},
				__ployNextSelf: { fetch: vi.fn() },
			};
			try {
				const response = await wrapper.fetch(
					new Request("https://example.com/api/revalidate", {
						method: "POST",
					}),
					platformEnv,
					{},
				);
				expect(response.status).toBe(status);
				expect(response.headers.get("x-ploy-cache")).toBe("bypass");
				if (status === 503) {
					expect(response.headers.get("retry-after")).toBe("1");
					expect(await response.text()).toContain("Cache revalidation failed");
					expect(error).toHaveBeenCalledWith(
						expect.stringContaining("did not take effect"),
					);
				} else {
					expect(await response.json()).toEqual({ revalidated: true });
					expect(error).not.toHaveBeenCalled();
				}
			} finally {
				error.mockRestore();
			}
		},
	);

	it("exposes only a non-enumerable facade, never the raw bindings", async () => {
		let userEnv: Record<string, unknown> = {};
		const wrapper = instantiateIsrWrapper({
			fetch: async (_request: Request, env: unknown) => {
				userEnv = env as Record<string, unknown>;
				return new Response("ok");
			},
		});
		const cacheCalls: Request[] = [];
		const selfCalls: Request[] = [];
		const platformEnv = {
			vars: { PUBLIC_VALUE: "visible" },
			__ployNextCache: {
				fetch: vi.fn(async (request: Request) => {
					cacheCalls.push(request);
					return Response.json({ success: true, value: '"cached"' });
				}),
			},
			__ployNextSelf: {
				fetch: vi.fn(async (request: Request) => {
					selfCalls.push(request);
					return new Response(null, {
						headers: { "x-nextjs-cache": "REVALIDATED" },
					});
				}),
			},
		};

		await wrapper.fetch(new Request("https://example.com/"), platformEnv, {});

		expect(Object.keys(userEnv)).toEqual(["vars"]);
		expect(JSON.parse(JSON.stringify(userEnv))).toEqual({
			vars: { PUBLIC_VALUE: "visible" },
		});
		expect({ ...userEnv }).toEqual({ vars: { PUBLIC_VALUE: "visible" } });
		expect("__ployNextCache" in userEnv).toBe(false);
		expect("__ployNextSelf" in userEnv).toBe(false);
		const descriptor = Object.getOwnPropertyDescriptor(
			userEnv,
			NEXTJS_CACHE_FACADE_NAME,
		);
		expect(descriptor).toMatchObject({
			enumerable: false,
			writable: false,
			configurable: false,
		});

		const facade = descriptor?.value as {
			get: (key: string) => Promise<unknown>;
			revalidate: (path: string, headers?: HeadersInit) => Promise<Response>;
		};
		expect(Object.keys(facade).sort()).toEqual([
			"delete",
			"get",
			"lock",
			"read",
			"revalidate",
			"set",
			"tags",
		]);
		expect(await facade.get("/pricing")).toBe("cached");
		expect(cacheCalls[0]?.url).toBe(`${ownCacheEndpoint}get`);
		const revalidated = await facade.revalidate("/pricing", {
			"x-prerender-revalidate": "preview",
		});
		expect(revalidated.headers.get("x-nextjs-cache")).toBe("REVALIDATED");
		expect(selfCalls[0]?.method).toBe("HEAD");
	});

	function isrPlatformEnv(selfCalls: Request[] = []) {
		return {
			vars: {},
			__ployNextCache: {
				fetch: vi.fn(async () => Response.json({ success: true, value: null })),
			},
			__ployNextSelf: {
				fetch: vi.fn(async (request: Request) => {
					selfCalls.push(request);
					return new Response(null, {
						headers: { "x-nextjs-cache": "REVALIDATED" },
					});
				}),
			},
		};
	}

	it("defines a non-enumerable WORKER_SELF_REFERENCE only for isr", async () => {
		const envs: Record<string, unknown>[] = [];
		const worker = {
			fetch: async (_request: Request, env: unknown) => {
				envs.push(env as Record<string, unknown>);
				return new Response("ok");
			},
		};
		await instantiateIsrWrapper(worker).fetch(
			new Request("https://example.com/"),
			isrPlatformEnv(),
			{},
		);
		await instantiateIsrWrapper(worker, false).fetch(
			new Request("https://example.com/"),
			isrPlatformEnv(),
			{},
		);
		const [isrEnv, plainEnv] = envs;
		expect(
			Object.getOwnPropertyDescriptor(isrEnv, "WORKER_SELF_REFERENCE"),
		).toMatchObject({
			enumerable: false,
			writable: false,
			configurable: false,
		});
		expect(Object.keys(isrEnv)).toEqual(["vars"]);
		expect(
			Object.keys(isrEnv.WORKER_SELF_REFERENCE as Record<string, unknown>),
		).toEqual(["fetch"]);
		expect(plainEnv).not.toHaveProperty("WORKER_SELF_REFERENCE");
		expect(plainEnv).not.toHaveProperty(NEXTJS_CACHE_FACADE_NAME);
		expect(generateWrapperCode(baseWrapperConfig({}))).not.toContain(
			"WORKER_SELF_REFERENCE",
		);
	});

	it("lets WORKER_SELF_REFERENCE reach only its own deployment with a HEAD revalidation", async () => {
		const selfCalls: Request[] = [];
		let selfReference:
			| { fetch: (input: string, init?: RequestInit) => Promise<Response> }
			| undefined;
		const wrapper = instantiateIsrWrapper({
			fetch: async (_request: Request, env: unknown) => {
				selfReference = (env as Record<string, typeof selfReference>)
					.WORKER_SELF_REFERENCE;
				return new Response("ok");
			},
		});
		await wrapper.fetch(
			new Request("https://example.com/"),
			isrPlatformEnv(selfCalls),
			{},
		);
		const revalidate = { "x-prerender-revalidate": "preview-id" };
		for (const [method, headers] of [
			["GET", revalidate],
			["POST", revalidate],
			["HEAD", {}],
		] as const) {
			const refused = await selfReference!.fetch(
				"https://example.com/blog/post",
				{ method, headers },
			);
			expect(refused.status).toBe(403);
		}
		expect(selfCalls).toHaveLength(0);

		const forged = await selfReference!.fetch(
			"https://other-project.example/blog/post?x=1",
			{
				method: "HEAD",
				headers: { ...revalidate, "x-ploy-host": "other-project.example" },
			},
		);
		expect(forged.status).toBe(200);
		expect(selfCalls).toHaveLength(1);
		const [call] = selfCalls;
		// The host is dropped: the request goes to the pinned self-binding.
		expect(new URL(call.url).host).not.toContain("other-project");
		expect(new URL(call.url).pathname).toBe("/blog/post");
		expect(new URL(call.url).search).toBe("?x=1");
		expect(call.method).toBe("HEAD");
	});

	it("labels isr responses with x-ploy-cache and age, and nothing else", async () => {
		const lastModified = Date.now() - 7_000;
		const worker = {
			fetch: async (_request: Request, env: unknown) => {
				const facade = (
					env as Record<string, { report: (e: unknown) => void }>
				)[NEXTJS_CACHE_FACADE_NAME];
				facade?.report({ kind: "entry", lastModified });
				return new Response("page", {
					headers: { "x-nextjs-cache": "HIT" },
				});
			},
		};
		const isr = await instantiateIsrWrapper(worker).fetch(
			new Request("https://example.com/time"),
			isrPlatformEnv(),
			{},
		);
		expect(isr.headers.get("x-ploy-cache")).toBe("hit");
		expect(Number(isr.headers.get("age"))).toBeGreaterThanOrEqual(6);
		expect(await isr.text()).toBe("page");

		const posted = await instantiateIsrWrapper(worker).fetch(
			new Request("https://example.com/time", { method: "POST" }),
			isrPlatformEnv(),
			{},
		);
		expect(posted.headers.get("x-ploy-cache")).toBe("bypass");

		const plain = await instantiateIsrWrapper(worker, false).fetch(
			new Request("https://example.com/time"),
			isrPlatformEnv(),
			{},
		);
		expect(plain.headers.get("x-ploy-cache")).toBeNull();
		expect(plain.headers.get("age")).toBeNull();
		expect(plain.headers.get("x-nextjs-cache")).toBe("HIT");
	});

	describe("worker loading", () => {
		function loaderEnv(manifest: BuildManifest, requestLogs?: "off") {
			let factory: () => Promise<unknown> = async () => undefined;
			const loader = {
				get: vi.fn((_id: string | null, load: () => Promise<unknown>) => {
					factory = load;
					return {
						getEntrypoint: () => ({
							fetch: async () => {
								await factory();
								return new Response(null, { status: 204 });
							},
						}),
					};
				}),
			};
			const s3 = vi.fn(async (url: string | Request) => {
				const path = String(url);
				if (path.endsWith("/sites/project/deployment/ploy-manifest.json")) {
					return Response.json(manifest);
				}
				return path.endsWith("/sites/project/deployment/index.js")
					? new Response("export default {};")
					: new Response("<Error><Code>NoSuchKey</Code></Error>", {
							status: 404,
						});
			});
			const exports = {
				PloyScopedService: vi.fn((options: unknown) => ({ scoped: options })),
				PloyAiTokenService: vi.fn(),
				PloyAnonymousOutbound: vi.fn(() => ({})),
				PloyDeploymentService: vi.fn((options: unknown) => ({
					deployment: options,
				})),
			};
			return {
				exports,
				factory: () => factory(),
				env: {
					loader,
					internal: {
						fetch: vi.fn(async () =>
							Response.json({
								projectId: "project",
								deploymentId: "deployment",
								projectKind: "dynamic",
								organizationId: "org",
								requestLogs,
							}),
						),
					},
					s3: { fetch: s3 },
					memoryCache: { read: vi.fn() },
					outbound: {},
					tail: {},
					S3_BUCKET: "ploy",
					S3_ENDPOINT: "http://s3.local",
					S3_REGION: "us-east-1",
					S3_ACCESS_KEY_ID: "key",
					S3_SECRET_ACCESS_KEY: "secret",
				} as never,
				ctx: { exports } as never,
			};
		}

		async function loadWorker(manifest: BuildManifest, requestLogs?: "off") {
			const setup = loaderEnv(manifest, requestLogs);
			const response = await serveModule.PloyPreflightService.fetch(
				new Request("http://handler-preflight/preflight", {
					method: "POST",
					body: JSON.stringify({
						projectId: "project",
						deploymentId: "deployment",
					}),
				}),
				setup.env,
				setup.ctx,
			);
			expect(response.status).toBe(200);
			// The preflight started the worker; build its config once more to
			// inspect it.
			const config = (await setup.factory()) as Record<string, unknown>;
			return { config, exports: setup.exports };
		}

		describe("replaced deployments", () => {
			// The handler looks for old workers once a second and keeps the time of
			// the last look, so each test starts later than the one before ended.
			let start = Date.now();

			afterEach(() => {
				vi.useRealTimers();
			});

			async function deployTwice(
				host: string,
				{
					canDrop = true,
					dropAfterMs = undefined as string | undefined,
					drop = vi.fn<(loaderId: string) => boolean>(() => true),
				} = {},
			) {
				vi.useFakeTimers({ toFake: ["Date"] });
				vi.setSystemTime((start += 86_400_000));
				const app = host.split(".")[0];
				const { env, ctx } = loaderEnv({ version: 1, mainModule: "index.js" });
				let deploymentId = `${app}-1`;
				const fakeEnv = {
					...(env as Record<string, unknown>),
					REPLACED_WORKER_DROP_AFTER_MS: dropAfterMs,
					loader: {
						get: () => ({
							getEntrypoint: () => ({
								fetch: async () => new Response("ok"),
							}),
						}),
						...(canDrop ? { drop } : {}),
					},
					internal: {
						fetch: vi.fn(async (url: string | Request) => {
							const { pathname } = new URL(
								typeof url === "string" ? url : url.url,
							);
							// A delivery names the deployment in the path.
							const named = /\/runtime\/project\/(.+)$/.exec(pathname)?.[1];
							return Response.json({
								projectId: "project",
								deploymentId: named ?? deploymentId,
								projectKind: "dynamic",
								organizationId: "org",
							});
						}),
					},
					memoryCache: {
						read: async (_key: string, load: () => Promise<unknown>) =>
							((await load()) as { value: unknown }).value,
					},
				} as never;
				const visit = async (
					headers: Record<string, string> = {},
					props?: Record<string, unknown>,
				) => {
					const response = await serveModule.default.fetch(
						new Request(`https://${host}/`, { headers }),
						fakeEnv,
						props ? ({ ...(ctx as object), props } as never) : ctx,
					);
					expect(response.status).toBe(200);
					expect(await response.text()).toBe("ok");
				};
				await visit();
				deploymentId = `${app}-2`;
				await visit();
				return {
					drop,
					visit,
					wait: (ms: number) => vi.setSystemTime(Date.now() + ms),
				};
			}

			it("drops the old worker a minute after the deploy", async () => {
				const { drop, visit, wait } = await deployTwice("replaced.example.com");
				wait(59_000);
				await visit();
				expect(drop).not.toHaveBeenCalled();
				wait(2_000);
				await visit();
				expect(drop.mock.calls).toEqual([
					[expect.stringContaining("replaced-1")],
				]);
			});

			it("answers as before when a worker cannot be unloaded", async () => {
				const error = vi.spyOn(console, "error").mockImplementation(() => {});
				const { drop, visit, wait } = await deployTwice("throws.example.com", {
					drop: vi.fn<(loaderId: string) => boolean>(() => {
						throw new Error("secret");
					}),
				});
				wait(61_000);
				await visit();
				expect(drop).toHaveBeenCalledTimes(1);
				expect(error.mock.calls).toEqual([
					["[handler] Could not unload a replaced worker"],
				]);
				// The worker is not tried again until it gets another request.
				wait(61_000);
				await visit();
				expect(drop).toHaveBeenCalledTimes(1);
			});

			it.each([
				["deliveries", "delivered", undefined],
				[
					"calls through a service binding",
					"bound",
					{
						targetDeploymentId: "bound-1",
						callerOrganizationId: "org",
						callerDeploymentId: "cron-1",
					},
				],
			])(
				"keeps a deployment that later %s still name",
				async (_, app, props) => {
					const host = `${app}.example.com`;
					const { drop, visit, wait } = await deployTwice(host);
					wait(61_000);
					await visit(
						{
							"X-Ploy-Trusted-Internal": "true",
							"X-Ploy-Host": host,
							"X-Ploy-Project-Id": "project",
							"X-Ploy-Deployment-Id": `${app}-1`,
						},
						props,
					);
					wait(61_000);
					await visit();
					expect(drop).not.toHaveBeenCalled();
				},
			);

			it("drops an old deployment that has refreshed a page through itself", async () => {
				const host = "isr.example.com";
				const { drop, visit, wait } = await deployTwice(host);
				wait(61_000);
				await visit(
					{
						"X-Ploy-Trusted-Internal": "true",
						"X-Ploy-Host": host,
						"X-Ploy-Project-Id": "project",
						"X-Ploy-Deployment-Id": "isr-1",
					},
					{
						targetDeploymentId: "isr-1",
						callerOrganizationId: "org",
						callerDeploymentId: "isr-1",
					},
				);
				expect(drop).not.toHaveBeenCalled();
				wait(61_000);
				await visit();
				expect(drop.mock.calls).toEqual([[expect.stringContaining("isr-1")]]);
			});

			it("leaves the workers alone when switched off", async () => {
				const { drop, visit, wait } = await deployTwice("off.example.com", {
					dropAfterMs: "0",
				});
				wait(3_600_000);
				await visit();
				expect(drop).not.toHaveBeenCalled();
			});

			it("serves as before on a runtime that cannot drop", async () => {
				const { visit, wait } = await deployTwice("cannot.example.com", {
					canDrop: false,
				});
				wait(3_600_000);
				await visit();
			});
		});

		it("binds the cache and self loopbacks only for an isr manifest", async () => {
			const { config, exports } = await loadWorker({
				version: 1,
				mainModule: "index.js",
				nextjs: { cache: "isr" },
			});
			const env = config.env as Record<string, unknown>;
			expect(Object.keys(env).sort()).toEqual([
				"__ployNextCache",
				"__ployNextSelf",
				"vars",
			]);
			expect(exports.PloyScopedService).toHaveBeenCalledWith({
				props: {
					projectId: "project",
					service: "broker",
					prefixes: [
						"/runtime/org/project/deployment/nextjs-cache/project/isr/",
					],
				},
			});
			expect(exports.PloyDeploymentService).toHaveBeenCalledWith({
				props: {
					bindingName: "__ployNextSelf",
					targetProjectId: "project",
					targetDeploymentId: "deployment",
					targetHost: "nextjs-revalidate.ploy.internal",
					callerProjectId: "project",
					callerDeploymentId: "deployment",
					callerOrganizationId: "org",
				},
			});
			expect(config.compatibilityFlags).toContain("disallow_importable_env");
			const modules = config.modules as Record<string, { js?: string }>;
			expect(modules["__ploy_runtime/nextjs-cache-runtime.js"]?.js).toBe(
				NEXTJS_CACHE_RUNTIME_CODE,
			);
			expect(modules["__ploy_wrapper.js"]?.js).toContain(
				"initializeNextjsCache(",
			);
		});

		it("pins request logs that are off to the bindings of the worker", async () => {
			const { exports } = await loadWorker(
				{ version: 1, mainModule: "index.js", nextjs: { cache: "isr" } },
				"off",
			);
			expect(exports.PloyScopedService).toHaveBeenCalledWith({
				props: expect.objectContaining({ requestLogs: "off" }) as unknown,
			});
		});

		it.each([
			["no nextjs options", { version: 1, mainModule: "index.js" }],
			[
				"static",
				{ version: 1, mainModule: "index.js", nextjs: { cache: "static" } },
			],
			[
				"disabled",
				{ version: 1, mainModule: "index.js", nextjs: { cache: "disabled" } },
			],
		] as [string, BuildManifest][])(
			"binds nothing extra for a manifest with %s",
			async (_name, manifest) => {
				const { config, exports } = await loadWorker(manifest);
				expect(Object.keys(config.env as object)).toEqual(["vars"]);
				expect(exports.PloyScopedService).not.toHaveBeenCalled();
				expect(exports.PloyDeploymentService).not.toHaveBeenCalled();
				expect(config.compatibilityFlags).toContain("disallow_importable_env");
				const modules = config.modules as Record<string, { js?: string }>;
				expect(
					Object.keys(modules).some((key) => key.includes("nextjs-cache")),
				).toBe(false);
				expect(modules["__ploy_wrapper.js"]?.js).not.toContain("__ployNext");
			},
		);
	});
});

describe("sandbox launch TTL of a loaded worker", () => {
	const TASK_TTL_SECONDS = 3600;
	// Starts a long task only where the platform reports that it enforces the
	// task's time limit.
	const WORKER = `
		function start(env) {
			if (env.SANDBOX.capabilities.launchTtlSeconds !== true) return false;
			return env.SANDBOX.get("task", { ttlSeconds: ${String(TASK_TTL_SECONDS)} })
				.startProcess("agent")
				.then(() => true);
		}
		export default {
			async fetch(request, env) {
				if (new URL(request.url).pathname === "/plain") return new Response("plain");
				if (new URL(request.url).pathname === "/size") {
					if (env.SANDBOX.capabilities.launchMachineType !== true) return new Response("no sizes");
					await env.SANDBOX.get("task", { machineType: "large" }).startProcess("agent");
					return new Response("large");
				}
				if (new URL(request.url).pathname === "/unchecked") {
					await env.SANDBOX.get("task", { ttlSeconds: ${String(TASK_TTL_SECONDS)} }).exec("true");
					return new Response("ran");
				}
				return (await start(env))
					? new Response("started")
					: new Response("refused", { status: 503 });
			},
			async scheduled(_event, env) {
				if (!(await start(env))) throw new Error("refused");
			},
		};`;

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	/** The sandbox service, which can go away and come back. */
	function sandboxService() {
		const calls: { path: string; launch?: unknown }[] = [];
		const service = {
			state: "away" as "away" | "hanging" | "docker" | "enforcing",
			/** Whether the provider applies a size; a service from before has no answer. */
			sizes: true as true | undefined,
			calls,
			questions: () =>
				calls.filter(({ path }) => path.endsWith("/capabilities")).length,
			fetch: async (request: Request | string) => {
				const { pathname } = new URL(
					typeof request === "string" ? request : request.url,
				);
				const body =
					typeof request !== "string" && request.method === "POST"
						? ((await request.json()) as { launch?: unknown })
						: undefined;
				calls.push({ path: pathname, launch: body?.launch });
				if (service.state === "away") {
					throw new Error("Network connection lost.");
				}
				if (service.state === "hanging") {
					const { signal } = request as Request;
					return await new Promise<Response>((_resolve, reject) => {
						signal.addEventListener("abort", () =>
							reject(signal.reason as Error),
						);
					});
				}
				const enforces = service.state === "enforcing";
				if (pathname === "/v1/sandboxes/capabilities") {
					return Response.json({
						launchTtlSeconds: enforces,
						launchMachineType: enforces && service.sizes,
					});
				}
				return body?.launch && !enforces
					? new Response(
							"launch.ttlSeconds is not supported by this sandbox provider",
							{ status: 400 },
						)
					: Response.json({ id: "process", status: "running" });
			},
		};
		return service;
	}

	/**
	 * Loads the worker through the handler and runs the modules it generated,
	 * bound to the handler's own scoped sandbox service. Returns one loaded
	 * copy, so what the copy keeps lasts from call to call.
	 */
	async function loadCopy(sandbox: ReturnType<typeof sandboxService>) {
		vi.useFakeTimers({ toFake: ["Date"] });
		let load: () => Promise<unknown> = async () => undefined;
		const env = {
			loader: {
				get: (_id: string | null, factory: () => Promise<unknown>) => {
					load = factory;
					return {
						getEntrypoint: () => ({
							fetch: async () => new Response(null, { status: 204 }),
						}),
					};
				},
			},
			internal: {
				fetch: async () =>
					Response.json({
						projectId: "project",
						deploymentId: "deployment",
						projectKind: "dynamic",
						organizationId: "org",
						sandboxBindings: [{ bindingName: "SANDBOX" }],
					}),
			},
			s3: {
				fetch: async (url: string | Request) =>
					String(url).endsWith("/sites/project/deployment/index.js")
						? new Response(WORKER)
						: new Response("<Error><Code>NoSuchKey</Code></Error>", {
								status: 404,
							}),
			},
			sandbox,
			memoryCache: { read: vi.fn() },
			S3_BUCKET: "ploy",
			S3_ENDPOINT: "http://s3.local",
			S3_REGION: "us-east-1",
			S3_ACCESS_KEY_ID: "key",
			S3_SECRET_ACCESS_KEY: "secret",
		} as never;
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		const loaded = await serveModule.PloyPreflightService.fetch(
			new Request("http://handler-preflight/preflight", {
				method: "POST",
				body: JSON.stringify({
					projectId: "project",
					deploymentId: "deployment",
				}),
			}),
			env,
			{
				exports: {
					PloyScopedService: ({ props }: { props: ScopedServiceProps }) => ({
						fetch: async (url: string, init?: RequestInit) =>
							await serveModule.PloyScopedService.fetch(
								new Request(url, init),
								env,
								{ props } as never,
							),
					}),
				},
			} as never,
		);
		expect(loaded.status).toBe(200);
		const config = (await load()) as {
			mainModule: string;
			modules: Record<string, { js: string }>;
			env: Record<string, unknown>;
		};
		const bundle = await build({
			entryPoints: [config.mainModule],
			bundle: true,
			write: false,
			format: "cjs",
			platform: "node",
			logLevel: "silent",
			plugins: [
				{
					name: "loaded-modules",
					setup: (plugin) => {
						plugin.onResolve({ filter: /.*/ }, ({ path, importer }) =>
							path.startsWith("node:")
								? { path, external: true }
								: {
										path: posix.join(posix.dirname(importer), path),
										namespace: "loaded",
									},
						);
						plugin.onLoad({ filter: /.*/, namespace: "loaded" }, (args) => ({
							contents: config.modules[args.path].js,
							loader: "js",
						}));
					},
				},
			],
		});
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const module = { exports: {} as { default?: unknown } };
		runInNewContext(bundle.outputFiles[0].text, {
			module,
			exports: module.exports,
			require: createRequire(import.meta.url),
			AbortSignal: {
				timeout: (ms: number) => {
					const controller = new AbortController();
					setTimeout(() => controller.abort(), ms);
					return controller.signal;
				},
			},
			Date,
			Headers,
			Request,
			Response,
			TextEncoder,
			URL,
			console: new Console(
				new Writable({ write: (_chunk, _encoding, done) => done() }),
			),
			crypto,
			setTimeout,
			clearTimeout,
		});
		const worker = module.exports.default as {
			fetch: (
				request: Request,
				env: unknown,
				ctx: unknown,
			) => Promise<Response>;
		};
		const ctx = { waitUntil: (_promise: Promise<unknown>) => undefined };
		const call = async (request: Request) => {
			const response = await worker.fetch(request, config.env, ctx);
			return { status: response.status, text: await response.text() };
		};
		/** Lets time pass until the call is over; returns how much it took. */
		const elapsedMs = async (pending: Promise<unknown>) => {
			const startedAt = Date.now();
			let endedAt: number | undefined;
			void pending.then(() => {
				endedAt = Date.now();
			});
			while (endedAt === undefined) {
				// Signing a scope token takes real turns of the event loop.
				await new Promise((resolve) => setImmediate(resolve));
				await vi.advanceTimersByTimeAsync(10);
			}
			return endedAt - startedAt;
		};
		return {
			get: async (path: string) =>
				await call(new Request(`https://app.example.com${path}`)),
			cron: async () => await call(cronTriggerRequest()),
			passSeconds: async (seconds: number) =>
				await vi.advanceTimersByTimeAsync(seconds * 1000),
			elapsedMs,
		};
	}

	const STARTED = {
		path: "/v1/sandboxes/task/processes/start",
		launch: { ttlSeconds: TASK_TTL_SECONDS },
	};
	const starts = (sandbox: ReturnType<typeof sandboxService>) =>
		sandbox.calls.filter(({ path }) => path === STARTED.path);

	it("a worker first used while the sandbox service is away advertises the TTL after it is back, without a reload (request)", async () => {
		const sandbox = sandboxService();
		const copy = await loadCopy(sandbox);
		expect(await copy.get("/task")).toEqual({ status: 503, text: "refused" });
		expect(starts(sandbox)).toEqual([]);

		sandbox.state = "enforcing";
		await copy.passSeconds(5);
		expect(await copy.get("/task")).toEqual({ status: 200, text: "started" });
		expect(starts(sandbox)).toEqual([STARTED]);
	});

	it("a worker first used while the sandbox service is away advertises the TTL after it is back, without a reload (cron run)", async () => {
		const sandbox = sandboxService();
		const copy = await loadCopy(sandbox);
		expect(await copy.cron()).toMatchObject({ status: 500 });

		sandbox.state = "enforcing";
		await copy.passSeconds(60);
		expect(await copy.cron()).toMatchObject({ status: 200 });
		expect(starts(sandbox)).toEqual([STARTED]);
	});

	it("however often the question fails, a start refused meanwhile works on the next try once the service is back", async () => {
		const sandbox = sandboxService();
		const copy = await loadCopy(sandbox);
		for (let pass = 0; pass < 20; pass++) {
			expect(await copy.get("/task")).toMatchObject({ status: 503 });
			await copy.passSeconds(5);
		}
		expect(sandbox.questions()).toBe(20);
		expect(starts(sandbox)).toEqual([]);

		sandbox.state = "enforcing";
		expect(await copy.get("/task")).toMatchObject({ status: 200 });
		await copy.passSeconds(3600);
		expect(await copy.get("/task")).toMatchObject({ status: 200 });
		// A yes is not asked again.
		expect(sandbox.questions()).toBe(21);
	});

	it("a loaded worker that asked a service from before the machine size learns it without a reload", async () => {
		const sandbox = sandboxService();
		sandbox.state = "enforcing";
		sandbox.sizes = undefined;
		const copy = await loadCopy(sandbox);
		expect(await copy.get("/size")).toMatchObject({ text: "no sizes" });

		sandbox.sizes = true;
		await copy.passSeconds(5);
		// This request asks and does not wait for the answer.
		expect(await copy.get("/plain")).toMatchObject({ text: "plain" });
		await vi.waitFor(async () => {
			expect(await copy.get("/size")).toMatchObject({ text: "large" });
		});
		await copy.passSeconds(3600);
		expect(await copy.get("/size")).toMatchObject({ text: "large" });
		expect(sandbox.questions()).toBe(2);
		expect(starts(sandbox).at(-1)).toEqual({
			path: STARTED.path,
			launch: { machineType: "large" },
		});
	});

	it("every cron pass asks again until there is a yes, also right after a failed question", async () => {
		const sandbox = sandboxService();
		const copy = await loadCopy(sandbox);
		expect(await copy.get("/task")).toMatchObject({ status: 503 });
		expect(await copy.cron()).toMatchObject({ status: 500 });
		expect(sandbox.questions()).toBe(2);

		sandbox.state = "enforcing";
		expect(await copy.cron()).toMatchObject({ status: 200 });
		expect(await copy.get("/task")).toMatchObject({ status: 200 });
		expect(sandbox.questions()).toBe(3);
	});

	it("a request that does not use the sandbox is answered while the service is away", async () => {
		const sandbox = sandboxService();
		const copy = await loadCopy(sandbox);
		expect(await copy.get("/plain")).toEqual({ status: 200, text: "plain" });
		expect(sandbox.questions()).toBe(1);
	});

	it("while the service hangs, pages wait 2 s once and then at most about 500 ms, cron runs 2 s, and a refused start works once it is back", async () => {
		const sandbox = sandboxService();
		sandbox.state = "hanging";
		const copy = await loadCopy(sandbox);
		const expectAbout = async (pending: Promise<unknown>, ms: number) => {
			const elapsed = await copy.elapsedMs(pending);
			expect(elapsed).toBeGreaterThanOrEqual(ms);
			expect(elapsed).toBeLessThanOrEqual(ms + 150);
		};
		await expectAbout(copy.get("/plain"), 2000);
		await copy.passSeconds(5);
		await expectAbout(copy.get("/plain"), 500);
		// The open question is over before the cron run asks its own.
		await copy.passSeconds(2);
		await expectAbout(copy.cron(), 2000);
		expect(sandbox.questions()).toBe(3);
		expect(await copy.get("/task")).toMatchObject({ status: 503 });

		sandbox.state = "enforcing";
		await copy.passSeconds(5);
		expect(await copy.get("/task")).toMatchObject({ status: 200 });
		expect(starts(sandbox)).toEqual([STARTED]);
	});

	it("a TTL the provider cannot enforce is refused, not dropped", async () => {
		const sandbox = sandboxService();
		sandbox.state = "docker";
		const copy = await loadCopy(sandbox);
		expect(await copy.get("/task")).toMatchObject({ status: 503 });
		await expect(copy.get("/unchecked")).rejects.toThrow(
			"Sandbox exec failed (status 400): launch.ttlSeconds is not supported",
		);
		expect(sandbox.calls.at(-1)).toEqual({
			path: "/v1/sandboxes/task/exec",
			launch: { ttlSeconds: TASK_TTL_SECONDS },
		});
	});
});

describe("protected response caching", () => {
	it.each(["static", "dynamic", "worker"])(
		"keeps signed-in %s responses out of shared caches",
		async (source) => {
			const url = "https://private.example/assets/app-abcd1234.js";
			const get = vi.fn(() => ({
				getEntrypoint: () => ({
					fetch: () =>
						new Response("private", {
							headers: {
								"Cache-Control": "public, max-age=3600",
								"CDN-Cache-Control": "public",
								"Cloudflare-CDN-Cache-Control": "public",
								"Souin-Cache-Control": "public",
								"Surrogate-Control": "public",
							},
						}),
				}),
			}));
			const s3 = vi.fn(async () => new Response("private"));
			const env = {
				S3_BUCKET: "ploy",
				S3_ENDPOINT: "http://s3.local",
				S3_REGION: "us-east-1",
				S3_ACCESS_KEY_ID: "key",
				S3_SECRET_ACCESS_KEY: "secret",
				s3: { fetch: s3 },
				loader: { get },
				memoryCache: {
					read: async (key: string) => {
						if (key.startsWith("deployment-access:")) {
							return { id: "user", email: "user@example.com" };
						}
						return {
							manifest:
								source === "worker"
									? { version: 1, assets: { runWorkerFirst: true } }
									: { version: 1, assets: {} },
							deployment: {
								projectId: "project",
								organizationId: "org",
								deploymentId: "deployment",
								projectKind: source === "static" ? "static" : "dynamic",
								accessProtection: {
									signInUrl: "https://ui.example/deployment-access",
								},
							},
						};
					},
				},
			};
			const visit = (headers: HeadersInit = {}) =>
				serveModule.default.fetch(
					new Request(url, { headers }),
					env as never,
					{} as never,
				);
			const member = await visit({ Cookie: "ploy-access=0123456789abcdef" });
			expect(member.status).toBe(200);
			expect(await member.text()).toBe("private");
			expect(member.headers.get("Cache-Control")).toBe("private, no-store");
			for (const name of [
				"CDN-Cache-Control",
				"Cloudflare-CDN-Cache-Control",
				"Surrogate-Control",
				"Souin-Cache-Control",
			]) {
				expect(member.headers.has(name)).toBe(false);
			}
			const anonymous = await visit();
			expect(anonymous.status).toBe(401);
			expect(anonymous.headers.get("Cache-Control")).toBe("private, no-store");
			expect(get).toHaveBeenCalledTimes(source === "worker" ? 1 : 0);
			expect(s3).toHaveBeenCalledTimes(source === "worker" ? 0 : 1);
		},
	);
});

describe("edge caching of pinned deployments", () => {
	it.each(["static", "dynamic", "worker"])(
		"stores a %s response only when the pin is part of the URL",
		async (source) => {
			const headers = {
				"Cache-Control": "public, max-age=3600",
				"CDN-Cache-Control": "public",
				"Cloudflare-CDN-Cache-Control": "public",
				"Souin-Cache-Control": "public",
				"Surrogate-Control": "public",
			};
			const env = {
				S3_BUCKET: "ploy",
				S3_ENDPOINT: "http://s3.local",
				S3_REGION: "us-east-1",
				S3_ACCESS_KEY_ID: "key",
				S3_SECRET_ACCESS_KEY: "secret",
				s3: { fetch: async () => new Response("logo") },
				loader: {
					get: () => ({
						getEntrypoint: () => ({
							fetch: async (request: Request) =>
								request.headers.has("If-None-Match")
									? new Response(null, { status: 304, headers })
									: new Response(request.method === "HEAD" ? null : "logo", {
											headers,
										}),
						}),
					}),
				},
				memoryCache: {
					read: async () => ({
						manifest: {
							version: 1,
							assets: { runWorkerFirst: source === "worker" },
						},
						deployment: {
							projectId: "project",
							organizationId: "org",
							deploymentId: "old",
							projectKind: source === "static" ? "static" : "dynamic",
						},
					}),
				},
			};
			const visit = async (
				search: string,
				pin?: string,
				{ method = "GET", ifNoneMatch = "", status = 200 } = {},
			) => {
				const response = await serveModule.default.fetch(
					new Request(`https://app.example/logo.png${search}`, {
						method,
						headers: {
							...(pin && { "x-deployment-id": pin }),
							...(ifNoneMatch && { "If-None-Match": ifNoneMatch }),
						},
					}),
					env as never,
					{} as never,
				);
				expect(response.status).toBe(status);
				expect(await response.text()).toBe(
					method === "GET" && status === 200 ? "logo" : "",
				);
				return response.headers;
			};

			for (const pinned of [
				await visit("", "old"),
				await visit("", "old", { method: "HEAD" }),
				await visit("", "old", { ifNoneMatch: "*", status: 304 }),
			]) {
				expect(pinned.get("Cache-Control")).toBe("private, no-store");
				for (const name of [
					"CDN-Cache-Control",
					"Cloudflare-CDN-Cache-Control",
					"Souin-Cache-Control",
					"Surrogate-Control",
				]) {
					expect(pinned.has(name)).toBe(false);
				}
			}
			for (const shared of [
				await visit(""),
				await visit("?dpl=old"),
				await visit("?dpl=old", "old"),
			]) {
				expect(shared.get("Cache-Control")).toMatch(/^public/);
			}
		},
	);
});
