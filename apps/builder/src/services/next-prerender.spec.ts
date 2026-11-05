import {
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { populateImmutableImageCache } from "./next-prerender.js";

vi.mock("./next-prerender-layout.js", () => ({
	resolvePrerenderCacheLayout: async () => ({
		deploymentNamespace: true,
		scopedKeys: true,
	}),
}));

describe("populateImmutableImageCache", () => {
	let root: string;
	const buildId = "test-build";
	let routes: Record<string, { initialRevalidateSeconds: number | false }> = {};

	async function put(path: string, value: unknown) {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, JSON.stringify(value));
	}

	async function image(
		path: string,
		revalidate: number | false,
		key = path,
		headers: Record<string, string> = {
			"content-type": "image/png",
			"cache-control": "public, max-age=3600",
		},
	) {
		routes[path] = { initialRevalidateSeconds: revalidate };
		const meta = {
			status: 200,
			headers,
			routeCache: { key, isFallback: false },
		};
		await put(join(root, ".next/server/app", `${path}.meta`), meta);
		await put(join(root, ".open-next/cache", buildId, `${key}.cache`), {
			type: "route",
			meta,
			body: "cHJlcmVuZGVyZWQ=",
		});
	}

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "ploy-next-prerender-"));
		routes = {};
		await mkdir(join(root, ".next"));
		await writeFile(join(root, ".next/BUILD_ID"), buildId);
		await put(join(root, ".next/required-server-files.json"), { config: {} });
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	async function populate() {
		await put(join(root, ".next/prerender-manifest.json"), { routes });
		return await populateImmutableImageCache(root);
	}

	it("publishes immutable images with legacy and Next.js 16 cache keys", async () => {
		await image("/opengraph-image", false);
		const key = "/route-cache/APP_ROUTE/hash/$/docs-og/start/image.png";
		await image("/docs-og/start/image.png", false, key);

		expect(await populate()).toBe(2);
		for (const cacheKey of ["/opengraph-image", key]) {
			const relative = `${buildId}/${cacheKey}.cache`;
			expect(
				await readFile(
					join(root, ".open-next/assets/cdn-cgi/_next_cache", relative),
					"utf8",
				),
			).toBe(await readFile(join(root, ".open-next/cache", relative), "utf8"));
		}
	});

	it("leaves dynamic and ISR routes uncached and excludes private fetch data", async () => {
		await image("/opengraph-image", false);
		await image("/isr", 60);
		await image("/dynamic", false);
		delete routes["/dynamic"];
		await image("/page", false);
		await put(join(root, ".next/server/app/page.meta"), {
			headers: { "content-type": "text/html" },
		});
		await put(join(root, ".open-next/cache/__fetch", buildId, "private"), {
			body: "private-fetch-data",
		});

		expect(await populate()).toBe(1);
		expect(
			await readdir(join(root, ".open-next/assets/cdn-cgi/_next_cache")),
		).toEqual([buildId]);
		expect(
			await readdir(
				join(root, ".open-next/assets/cdn-cgi/_next_cache", buildId),
			),
		).toEqual(["opengraph-image.cache"]);
	});

	it.each<Record<string, string>>([
		{ "set-cookie": "session=personalized" },
		{ "www-authenticate": "Bearer" },
		{ "cache-control": "private, max-age=60" },
		{ "cache-control": "no-store" },
		{ vary: "Cookie" },
		{ vary: "Authorization, Accept-Encoding" },
		{ vary: "*" },
	])("excludes personalized image metadata %j", async (headers) => {
		await image("/personalized", false, "/personalized", {
			"content-type": "image/png",
			...headers,
		});
		expect(await populate()).toBe(0);
	});

	it.each([
		"../outside",
		"%2e%2e/outside",
		"nested%2f..%2foutside",
		"nested%5c..%5coutside",
	])("rejects unsafe cache key %s", async (key) => {
		await image("/opengraph-image", false, key);
		await expect(populate()).rejects.toThrow("Invalid prerender cache key");
	});

	it("preserves encoded route keys", async () => {
		await image("/docs-og/hello%20world/image.png", false);
		expect(await populate()).toBe(1);
	});

	it("supports Pages Router-only builds", async () => {
		expect(await populate()).toBe(0);
	});
});
