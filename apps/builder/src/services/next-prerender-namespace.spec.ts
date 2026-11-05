import {
	mkdir,
	mkdtemp,
	readFile,
	rename,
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

let root: string;
const route = "/docs-og/hello%20world/image.png";
const key = `/route-cache/APP_ROUTE/${"a".repeat(64)}/$${route}`;
const cache = {
	type: "route",
	meta: { status: 200, headers: { "content-type": "image/png" } },
	body: "iVBORw0KGgo=",
};
async function put(path: string, value: unknown) {
	const target = join(root, path);
	await mkdir(dirname(target), { recursive: true });
	await writeFile(target, JSON.stringify(value));
}
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "ploy-cache-namespace-"));
	await mkdir(join(root, ".next"));
	await writeFile(join(root, ".next/BUILD_ID"), "next-build");
	await put(".next/required-server-files.json", {
		config: { deploymentId: "deployment" },
	});
	await put(".next/prerender-manifest.json", {
		routes: { [route]: { initialRevalidateSeconds: false } },
	});
	await put(`.next/server/app${route}.meta`, {
		...cache.meta,
		routeCache: { key, isFallback: false },
	});
	await put(`.open-next/cache/deployment${key}.cache`, cache);
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});
describe("immutable image cache namespace", () => {
	it("uses the adapter's resolved deployment ID, preserving scoped and encoded route keys", async () => {
		expect(await populateImmutableImageCache(root)).toBe(1);
		expect(
			JSON.parse(
				await readFile(
					join(
						root,
						`.open-next/assets/cdn-cgi/_next_cache/deployment${key}.cache`,
					),
					"utf8",
				),
			),
		).toEqual(cache);
	});
	it.each([undefined, null])(
		"falls back to BUILD_ID only for an absent deployment ID (%s)",
		async (deploymentId) => {
			await put(".next/required-server-files.json", {
				config: { deploymentId },
			});
			await rename(
				join(root, ".open-next/cache/deployment"),
				join(root, ".open-next/cache/next-build"),
			);
			expect(await populateImmutableImageCache(root)).toBe(1);
		},
	);
	it("does not search another namespace or fall back to a Next body when the exact cache entry is missing", async () => {
		await rename(
			join(root, ".open-next/cache/deployment"),
			join(root, ".open-next/cache/next-build"),
		);
		await writeFile(
			join(root, `.next/server/app${route}.body`),
			Buffer.from(cache.body, "base64"),
		);
		await expect(populateImmutableImageCache(root)).rejects.toMatchObject({
			code: "ENOENT",
		});
	});
	it.each([
		"",
		"..",
		"../outside",
		"/outside",
		"%2e%2e",
		"nested%2foutside",
		"nested\\outside",
		42,
		{},
		[],
	])("rejects malformed or unsafe deployment IDs %j", async (deploymentId) => {
		await put(".next/required-server-files.json", { config: { deploymentId } });
		await expect(populateImmutableImageCache(root)).rejects.toThrow(
			"Invalid prerender cache namespace",
		);
	});
	it("fails explicitly for a missing resolved Next configuration", async () => {
		await rm(join(root, ".next/required-server-files.json"));
		await expect(populateImmutableImageCache(root)).rejects.toMatchObject({
			code: "ENOENT",
		});
	});
	it.each([null, {}, { config: null }, { config: [] }])(
		"rejects malformed resolved configuration %j",
		async (config) => {
			await put(".next/required-server-files.json", config);
			await expect(populateImmutableImageCache(root)).rejects.toThrow();
		},
	);
	it("does not publish an image-named HTML response", async () => {
		await put(`.next/server/app${route}.meta`, {
			status: 200,
			headers: { "content-type": "text/html" },
			routeCache: { key },
		});
		expect(await populateImmutableImageCache(root)).toBe(0);
	});
	it.each(["app", "page", "fetch"])(
		"does not publish an adapter %s entry even with image metadata",
		async (type) => {
			await put(`.open-next/cache/deployment${key}.cache`, { ...cache, type });
			expect(await populateImmutableImageCache(root)).toBe(0);
		},
	);
	it("does not publish a fallback route", async () => {
		await put(`.next/server/app${route}.meta`, {
			...cache.meta,
			routeCache: { key, isFallback: true },
		});
		expect(await populateImmutableImageCache(root)).toBe(0);
	});
});

it.each(["{", "null", '{"headers":{"content-type":42}}'])(
	"fails closed for malformed image metadata %s",
	async (metadata) => {
		await writeFile(join(root, `.next/server/app${route}.meta`), metadata);
		await expect(populateImmutableImageCache(root)).rejects.toThrow();
	},
);
it("fails explicitly for malformed exact cache JSON", async () => {
	await writeFile(join(root, `.open-next/cache/deployment${key}.cache`), "{");
	await expect(populateImmutableImageCache(root)).rejects.toThrow();
});
it("requires the exact adapter cache even when neither it nor a Next body exists", async () => {
	await rm(join(root, `.open-next/cache/deployment${key}.cache`));
	await expect(populateImmutableImageCache(root)).rejects.toMatchObject({
		code: "ENOENT",
	});
});

it.each(["release-1.2.3+build.7", "release~candidate", "release@v1:build=7"])(
	"preserves safe adapter namespace characters in %s",
	async (deploymentId) => {
		await put(".next/required-server-files.json", { config: { deploymentId } });
		await rename(
			join(root, ".open-next/cache/deployment"),
			join(root, ".open-next/cache", deploymentId),
		);
		expect(await populateImmutableImageCache(root)).toBe(1);
		expect(
			JSON.parse(
				await readFile(
					join(
						root,
						`.open-next/assets/cdn-cgi/_next_cache/${deploymentId}${key}.cache`,
					),
					"utf8",
				),
			),
		).toEqual(cache);
	},
);
