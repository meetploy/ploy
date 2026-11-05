import {
	link,
	mkdir,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
	mkdtemp,
} from "fs/promises";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	findPloyHandlersFile,
	NEXTJS_WRANGLER_VERSION,
	OPENNEXT_CLOUDFLARE_VERSION,
	patchOpenNextPreviewProps,
	setupNextJsProject,
	prepareNextJsStaticCache,
	buildNextJsProject,
} from "./build-nextjs.js";

vi.mock("@/utils/exec-stream.js", () => ({
	execStream: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
}));

describe("findPloyHandlersFile", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = join(tmpdir(), `build-nextjs-test-${String(Date.now())}`);
		await mkdir(testDir, { recursive: true });
	});

	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});

	it("returns null when no handlers file exists", async () => {
		expect(await findPloyHandlersFile(testDir)).toBeNull();
	});

	it("finds a ploy.ts handlers file in the project root", async () => {
		await writeFile(join(testDir, "ploy.ts"), "export default {};");

		expect(await findPloyHandlersFile(testDir)).toBe("ploy.ts");
	});

	it("finds a worker entry for Next.js + worker combos", async () => {
		await mkdir(join(testDir, "worker"), { recursive: true });
		await writeFile(
			join(testDir, "worker", "index.ts"),
			"export default { async scheduled() {} };",
		);

		expect(await findPloyHandlersFile(testDir)).toBe("worker/index.ts");
	});

	it("prefers ploy.ts over the worker entry", async () => {
		await writeFile(join(testDir, "ploy.ts"), "export default {};");
		await mkdir(join(testDir, "worker"), { recursive: true });
		await writeFile(
			join(testDir, "worker", "index.ts"),
			"export default { async scheduled() {} };",
		);

		expect(await findPloyHandlersFile(testDir)).toBe("ploy.ts");
	});
});

describe("setupNextJsProject", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = join(tmpdir(), `setup-nextjs-test-${String(Date.now())}`);
		await mkdir(join(testDir, "node_modules", "@opennextjs", "cloudflare"), {
			recursive: true,
		});
		await mkdir(join(testDir, "node_modules", "wrangler"), {
			recursive: true,
		});
	});

	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});

	it("disables function name preservation in the worker bundle", async () => {
		await setupNextJsProject({
			workingDir: testDir,
			buildCommandDir: testDir,
			projectDir: testDir,
			packageManager: {
				name: "pnpm",
				installCommand: "pnpm install --frozen-lockfile",
				lockfile: "pnpm-lock.yaml",
			},
		});

		const config = JSON.parse(
			await readFile(join(testDir, "wrangler.json"), "utf-8"),
		) as { keep_names?: boolean };

		expect(config.keep_names).toBe(false);
	});
});

describe("default OpenNext adapter", () => {
	// Regression: the builder installed @opennextjs/cloudflare 1.17.3 into
	// Next.js apps without their own adapter. It rejects Next.js 16 `proxy.ts`
	// ("Node.js middleware is not currently supported") and crashes Next.js 16.4
	// at runtime ("Unexpected loadManifest(/.next/server/preview-props.json)").
	it("supports Node.js middleware (proxy.ts)", () => {
		const [major, minor, patch] =
			OPENNEXT_CLOUDFLARE_VERSION.split(".").map(Number);
		expect(major).toBe(1);
		expect(minor * 1000 + patch).toBeGreaterThanOrEqual(20 * 1000 + 3);
	});

	it("is the version the nextjs-proxy e2e example builds with", async () => {
		const example = JSON.parse(
			await readFile(
				join(
					import.meta.dirname,
					"../../../../examples/nextjs-proxy/package.json",
				),
				"utf-8",
			),
		) as { devDependencies: Record<string, string> };

		expect(example.devDependencies["@opennextjs/cloudflare"]).toBe(
			OPENNEXT_CLOUDFLARE_VERSION,
		);
		expect(example.devDependencies.wrangler).toBe(NEXTJS_WRANGLER_VERSION);
	});
});

describe("patchOpenNextPreviewProps", () => {
	const plugin = join(
		"dist",
		"cli",
		"build",
		"patches",
		"plugins",
		"load-manifest.js",
	);
	const upstream = `const manifests = await glob(join(dotNextDir, "**/{*-manifest,required-server-files,prefetch-hints}.json"), {`;
	let testDir: string;
	let store: string;
	let app: string;

	beforeEach(async () => {
		testDir = join(tmpdir(), `opennext-patch-test-${String(Date.now())}`);
		// pnpm layout: the app links to the package in the virtual store, whose
		// files are hard links into the shared content store.
		store = join(testDir, "store", "load-manifest.js");
		const pkg = join(testDir, "node_modules", ".pnpm", "cloudflare");
		app = join(testDir, "apps", "web");
		await mkdir(join(pkg, dirname(plugin)), { recursive: true });
		await mkdir(dirname(store), { recursive: true });
		await mkdir(join(app, "node_modules", "@opennextjs"), { recursive: true });
		await writeFile(store, upstream);
		await link(store, join(pkg, plugin));
		await symlink(pkg, join(app, "node_modules", "@opennextjs", "cloudflare"));
	});

	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});

	// Regression: Next.js 16.4 apps built with OpenNext crashed on every
	// request with "Unexpected loadManifest(/.next/server/preview-props.json)".
	it("inlines preview-props.json without touching the shared store", async () => {
		const patched = await patchOpenNextPreviewProps([app, app]);

		expect(patched).toHaveLength(1);
		expect(await readFile(patched[0], "utf-8")).toContain(
			`"**/{*-manifest,required-server-files,prefetch-hints,preview-props}.json"`,
		);
		expect(await readFile(store, "utf-8")).toBe(upstream);
	});

	it("is idempotent", async () => {
		await patchOpenNextPreviewProps([app]);

		expect(await patchOpenNextPreviewProps([app])).toEqual([]);
	});

	it("leaves adapters with a different patch shape alone", async () => {
		const target = await realpath(
			join(app, "node_modules", "@opennextjs", "cloudflare", plugin),
		);
		await rm(target);
		await writeFile(target, "const manifests = [];");

		expect(await patchOpenNextPreviewProps([app])).toEqual([]);
		expect(await readFile(target, "utf-8")).toBe("const manifests = [];");
	});

	it("skips directories without the adapter", async () => {
		expect(await patchOpenNextPreviewProps([testDir])).toEqual([]);
	});
});
describe("Next.js static cache configuration", () => {
	let testDir: string;
	beforeEach(async () => {
		testDir = join(tmpdir(), `nextjs-static-cache-${String(Date.now())}`);
		await mkdir(join(testDir, "node_modules/@opennextjs/cloudflare"), {
			recursive: true,
		});
		await mkdir(join(testDir, "node_modules/wrangler"), { recursive: true });
	});
	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});
	async function setup(cache?: "static" | "disabled") {
		const ployConfig = { kind: "nextjs" as const, nextjs: { cache } };
		await setupNextJsProject({
			workingDir: testDir,
			buildCommandDir: testDir,
			projectDir: testDir,
			packageManager: {
				name: "pnpm",
				installCommand: "pnpm install",
				lockfile: "pnpm-lock.yaml",
			},
			ployConfig,
		});
		return await readFile(join(testDir, "open-next.config.ts"), "utf-8");
	}
	it("opts into read-only prerenders and cache interception using the ASSETS binding", async () => {
		const config = await setup("static");
		expect(config).toContain("static-assets-incremental-cache");
		expect(config).toContain("incrementalCache: staticAssetsIncrementalCache");
		expect(config).toContain("enableCacheInterception: true");
		const wrangler = JSON.parse(
			await readFile(join(testDir, "wrangler.json"), "utf-8"),
		) as Record<string, unknown>;
		expect(wrangler.assets).toEqual({
			binding: "ASSETS",
			directory: ".open-next/assets",
			run_worker_first: true,
		});
		expect(wrangler).not.toHaveProperty("r2_buckets");
		expect(wrangler).not.toHaveProperty("queues");
	});
	it("keeps general caching disabled by default and removes an earlier opt-in", async () => {
		const defaultConfig = await setup();
		expect(defaultConfig).toContain("incrementalCache: prerenderedImages");
		expect(defaultConfig).not.toContain("enableCacheInterception: true");
		await setup("static");
		const disabledConfig = await setup("disabled");
		expect(disabledConfig).toContain("incrementalCache: prerenderedImages");
		expect(disabledConfig).not.toContain("enableCacheInterception: true");
	});
});
describe("prepareNextJsStaticCache", () => {
	let testDir: string;
	beforeEach(async () => {
		testDir = join(tmpdir(), `nextjs-cache-assets-${String(Date.now())}`);
		await mkdir(join(testDir, ".next"), { recursive: true });
		await writeFile(
			join(testDir, ".next/prerender-manifest.json"),
			JSON.stringify({
				routes: { "/": { initialRevalidateSeconds: false } },
				dynamicRoutes: {},
			}),
		);
		await mkdir(join(testDir, ".open-next/cache/build-id/nested"), {
			recursive: true,
		});
		await mkdir(join(testDir, ".open-next/cache/__fetch/build-id"), {
			recursive: true,
		});
		await writeFile(
			join(testDir, ".open-next/cache/build-id/nested/page.cache"),
			'{"html":"prerendered"}',
		);
		await writeFile(
			join(testDir, ".open-next/cache/__fetch/build-id/fetch-key"),
			'{"data":"private fetch payload"}',
		);
	});
	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});
	it("stages prerenders and fetch payloads at the adapter's exact asset URLs", async () => {
		await prepareNextJsStaticCache(testDir);
		const root = join(testDir, ".open-next/assets/cdn-cgi/_next_cache");
		expect(
			await readFile(join(root, "build-id/nested/page.cache"), "utf-8"),
		).toBe('{"html":"prerendered"}');
		expect(
			await readFile(join(root, "__fetch/build-id/fetch-key"), "utf-8"),
		).toBe('{"data":"private fetch payload"}');
	});
	it.each([
		{
			routes: { "/pricing": { initialRevalidateSeconds: 60 } },
			dynamicRoutes: {},
		},
		{ routes: {}, dynamicRoutes: { "/post/[id]": { fallbackRevalidate: 30 } } },
	])("refuses ISR instead of freezing revalidating pages", async (manifest) => {
		await writeFile(
			join(testDir, ".next/prerender-manifest.json"),
			JSON.stringify(manifest),
		);
		await expect(prepareNextJsStaticCache(testDir)).rejects.toThrow(
			"does not support ISR",
		);
	});
	it("fails the build when the prerender cache cannot be staged", async () => {
		await rm(join(testDir, ".open-next/cache"), { recursive: true });
		await expect(prepareNextJsStaticCache(testDir)).rejects.toThrow();
	});
});

describe("immutable image assets", () => {
	it("reads staged images without enabling general cache interception", async () => {
		const root = await mkdtemp(join(tmpdir(), "ploy-image-config-"));
		try {
			await mkdir(join(root, "node_modules/@opennextjs/cloudflare"), {
				recursive: true,
			});
			await mkdir(join(root, "node_modules/wrangler"), { recursive: true });
			await setupNextJsProject({
				workingDir: root,
				buildCommandDir: root,
				projectDir: root,
				packageManager: {
					name: "pnpm",
					installCommand: "pnpm install",
					lockfile: "pnpm-lock.yaml",
				},
			});
			const config = await readFile(join(root, "open-next.config.ts"), "utf8");
			expect(config).toContain(
				"get: staticAssetsCache.get.bind(staticAssetsCache)",
			);
			expect(config).toContain("async set() {}");
			expect(config).not.toContain("enableCacheInterception: true");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
	it("emits the asset binding with general static caching disabled", async () => {
		const root = await mkdtemp(join(tmpdir(), "ploy-next-assets-"));
		try {
			await mkdir(join(root, "dist"));
			await mkdir(join(root, ".next"));
			await mkdir(join(root, ".open-next"));
			await writeFile(join(root, "dist/worker.js"), "export default {};");
			await writeFile(
				join(root, "next.config.mjs"),
				"export default { output: 'standalone' };",
			);
			await writeFile(join(root, ".next/BUILD_ID"), "test-build");
			await writeFile(
				join(root, ".next/prerender-manifest.json"),
				JSON.stringify({ routes: {} }),
			);
			const result = await buildNextJsProject(
				{
					workingDir: root,
					buildCommandDir: root,
					projectDir: root,
					packageManager: {
						name: "pnpm",
						installCommand: "pnpm install",
						lockfile: "pnpm-lock.yaml",
					},
				},
				"next.config.mjs",
			);
			expect(result).toMatchObject({ assetConfig: { binding: "ASSETS" } });
			expect(
				JSON.parse(
					await readFile(join(root, "dist/ploy-manifest.json"), "utf8"),
				),
			).toMatchObject({
				version: 1,
				mainModule: "worker.js",
				assets: { binding: "ASSETS" },
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
