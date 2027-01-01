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
import { runInNewContext } from "node:vm";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { transpileModule } from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	findPloyHandlersFile,
	ployHandlersRequirement,
	NEXTJS_WRANGLER_VERSION,
	OPENNEXT_CLOUDFLARE_VERSION,
	patchOpenNextOnMatchHeaders,
	patchOpenNextPreviewProps,
	setupNextJsProject,
	prepareNextJsStaticCache,
	buildNextJsProject,
	patchOpenNextRequestContext,
	allowsUnsupportedNextMajor,
	readNextMajorVersion,
} from "./build-nextjs.js";

vi.mock("./next-prerender-layout.js", () => ({
	resolveOpenNextCli: async () =>
		"/synthetic/opennextjs-cloudflare/dist/cli/index.js",
}));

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
describe("patchOpenNextOnMatchHeaders", () => {
	const upstream = `export function loadRoutesManifest(nextDir) {
    const routesManifest = JSON.parse(json);
    return {
        redirects: routesManifest.redirects ?? [],
    };
}
export function loadConfigHeaders(nextDir) {
    const filePath = path.join(nextDir, "routes-manifest.json");
    const json = fs.readFileSync(filePath, "utf-8");
    const routesManifest = JSON.parse(json);
    return routesManifest.headers;
}
`;
	let testDir: string;
	let store: string;
	let app: string;
	let util: string;

	beforeEach(async () => {
		testDir = await mkdtemp(join(tmpdir(), "opennext-on-match-"));
		// pnpm layout: @opennextjs/aws sits next to @opennextjs/cloudflare in
		// the virtual store, and its files are hard links into the content store.
		const scope = join(
			testDir,
			"node_modules/.pnpm/@opennextjs+cloudflare/node_modules/@opennextjs",
		);
		const aws = join(scope, "aws");
		util = join(aws, "dist/adapters/config/util.js");
		store = join(testDir, "store", "util.js");
		app = join(testDir, "apps", "web");
		await mkdir(join(scope, "cloudflare"), { recursive: true });
		await writeFile(join(scope, "cloudflare/package.json"), "{}");
		await mkdir(dirname(util), { recursive: true });
		await writeFile(
			join(aws, "package.json"),
			JSON.stringify({
				name: "@opennextjs/aws",
				exports: { "./*": { default: "./dist/*" } },
			}),
		);
		await mkdir(dirname(store), { recursive: true });
		await writeFile(store, upstream);
		await link(store, util);
		await mkdir(join(app, "node_modules", "@opennextjs"), { recursive: true });
		await symlink(
			join(scope, "cloudflare"),
			join(app, "node_modules", "@opennextjs", "cloudflare"),
		);
	});

	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});

	// Regression: pages served from the static cache carried no
	// x-nextjs-deployment-id, so the client router discarded every prefetch.
	it("applies onMatchHeaders without touching the shared store", async () => {
		const patched = await patchOpenNextOnMatchHeaders([app, app]);

		expect(patched).toEqual([await realpath(util)]);
		const contents = await readFile(util, "utf-8");
		const load = runInNewContext(
			`(${contents.slice(contents.indexOf("function loadConfigHeaders"))})`,
			{
				path: { join: (...parts: string[]) => parts.join("/") },
				fs: {
					readFileSync: () =>
						JSON.stringify({
							headers: [{ source: "/a" }],
							onMatchHeaders: [{ source: "/:path*" }],
						}),
				},
			},
		) as (dir: string) => unknown;
		expect(load(".next")).toEqual([{ source: "/a" }, { source: "/:path*" }]);
		expect(contents).toContain("redirects: routesManifest.redirects ?? []");
		expect(await readFile(store, "utf-8")).toBe(upstream);
	});

	it("keeps manifests without onMatchHeaders working", async () => {
		await patchOpenNextOnMatchHeaders([app]);
		const contents = await readFile(util, "utf-8");
		const load = runInNewContext(
			`(${contents.slice(contents.indexOf("function loadConfigHeaders"))})`,
			{
				path: { join: (...parts: string[]) => parts.join("/") },
				fs: { readFileSync: () => "{}" },
			},
		) as (dir: string) => unknown;

		expect(load(".next")).toEqual([]);
	});

	it("is idempotent", async () => {
		await patchOpenNextOnMatchHeaders([app]);

		expect(await patchOpenNextOnMatchHeaders([app])).toEqual([]);
	});

	it("leaves adapters that already apply onMatchHeaders alone", async () => {
		await rm(util);
		const fixed =
			"export function loadConfigHeaders(nextDir) {\n    return [...routesManifest.headers, ...routesManifest.onMatchHeaders];\n}\n";
		await writeFile(util, fixed);

		expect(await patchOpenNextOnMatchHeaders([app])).toEqual([]);
		expect(await readFile(util, "utf-8")).toBe(fixed);
	});

	it("skips directories without the adapter", async () => {
		expect(await patchOpenNextOnMatchHeaders([testDir])).toEqual([]);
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
		expect(await setup("disabled")).toBe(disabledConfig);
		expect(await setup()).toBe(defaultConfig);
		const staticConfig = await setup("static");
		expect(staticConfig).toContain("enableCacheInterception: true");
		expect(await setup("static")).toBe(staticConfig);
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
			expect(config).toContain("get: readCache");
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
describe("unsupported Next.js majors", () => {
	async function buildWithNext(version: string | null, customConfig?: string) {
		const root = await mkdtemp(join(tmpdir(), "ploy-next-version-"));
		try {
			await mkdir(join(root, "dist"));
			await mkdir(join(root, ".next"));
			await mkdir(join(root, ".open-next"));
			await writeFile(join(root, "dist/worker.js"), "export default {};");
			await writeFile(join(root, "package.json"), "{}");
			await writeFile(
				join(root, "next.config.mjs"),
				customConfig ?? "export default { output: 'standalone' };",
			);
			await writeFile(join(root, ".next/BUILD_ID"), "test-build");
			await writeFile(
				join(root, ".next/prerender-manifest.json"),
				JSON.stringify({ routes: {} }),
			);
			if (version) {
				await mkdir(join(root, "node_modules/next"), { recursive: true });
				await writeFile(
					join(root, "node_modules/next/package.json"),
					JSON.stringify({ name: "next", version }),
				);
			}
			const { execStream } = await import("@/utils/exec-stream.js");
			vi.mocked(execStream).mockClear();
			await buildNextJsProject(
				{
					workingDir: root,
					buildCommandDir: root,
					projectDir: root,
					customBuildCommand: customConfig ? "pnpm next build" : undefined,
					environmentVariables: { SITE_NAME: "example" },
					packageManager: {
						name: "pnpm",
						installCommand: "pnpm install",
						lockfile: "pnpm-lock.yaml",
					},
				},
				"next.config.mjs",
			);
			const openNext = vi
				.mocked(execStream)
				.mock.calls.find(
					([, options]) => options?.command === "opennextjs-cloudflare build",
				);
			return {
				major: await readNextMajorVersion(root, root),
				customEnv: vi
					.mocked(execStream)
					.mock.calls.find(([command]) => command === "pnpm next build")?.[1]
					?.env,
				config: await readFile(join(root, "next.config.mjs"), "utf8"),
				args: openNext?.[0] as string[],
			};
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}

	async function installNext(dir: string, manifest: string) {
		await mkdir(join(dir, "node_modules/next"), { recursive: true });
		await writeFile(join(dir, "node_modules/next/package.json"), manifest);
	}

	it.each([
		`const config = { reactStrictMode: true }; export default withMDX(config);`,
		`import defaults from "./defaults.js"; export default { ...defaults };`,
	])(
		"uses standalone mode for a custom Next build without rewriting %s",
		async (source) => {
			const { args, customEnv, config } = await buildWithNext("16.3.0", source);
			expect(customEnv).toMatchObject({
				NEXT_PRIVATE_STANDALONE: "true",
				NODE_ENV: "production",
				SITE_NAME: "example",
			});
			expect(args).toContain("--skipNextBuild");
			expect(config).toBe(source);
		},
	);

	it("leaves resolved standalone output alone for a custom Next build", async () => {
		const source = `export default { output: "standalone" };`;
		const { customEnv, config } = await buildWithNext("16.3.0", source);
		expect(config).toBe(source);
		expect(customEnv).not.toHaveProperty("NEXT_PRIVATE_STANDALONE");
	});

	// Regression: OpenNext 1.20.10 exits with "Next.js version 15.5.24 is not
	// supported by the Next.js team" once Next.js 15 left its support window.
	it("still builds Next.js 15 apps", async () => {
		const { major, args } = await buildWithNext("15.5.24");
		expect(major).toBe(15);
		expect(args).toContain("--dangerouslyUseUnsupportedNextVersion");
	});

	it("keeps OpenNext's version check for other majors", async () => {
		for (const version of ["14.2.30", "16.3.0"]) {
			const { args } = await buildWithNext(version);
			expect(args).not.toContain("--dangerouslyUseUnsupportedNextVersion");
		}
	});

	it("keeps the check when the Next.js version cannot be read", async () => {
		const { major, args } = await buildWithNext(null);
		expect(major).toBeUndefined();
		expect(args).not.toContain("--dangerouslyUseUnsupportedNextVersion");
	});

	it("allows only the listed majors", () => {
		expect(allowsUnsupportedNextMajor(15)).toBe(true);
		expect(allowsUnsupportedNextMajor(14)).toBe(false);
		expect(allowsUnsupportedNextMajor(undefined)).toBe(false);
	});

	describe("readNextMajorVersion", () => {
		let outer: string;
		let repo: string;
		let app: string;

		beforeEach(async () => {
			outer = await mkdtemp(join(tmpdir(), "ploy-next-major-"));
			repo = join(outer, "repo");
			app = join(repo, "apps/web");
			await mkdir(app, { recursive: true });
		});

		afterEach(async () => {
			await rm(outer, { recursive: true, force: true });
		});

		it("finds a next hoisted to the monorepo root", async () => {
			await installNext(repo, JSON.stringify({ version: "15.5.24" }));
			expect(await readNextMajorVersion(app, repo)).toBe(15);
		});

		it("prefers the app's own next over the hoisted one", async () => {
			await installNext(repo, JSON.stringify({ version: "16.3.0" }));
			await installNext(app, JSON.stringify({ version: "15.5.24" }));
			expect(await readNextMajorVersion(app, repo)).toBe(15);
		});

		it("ignores a next above the project directory", async () => {
			await installNext(outer, JSON.stringify({ version: "15.5.24" }));
			expect(await readNextMajorVersion(app, repo)).toBeUndefined();
		});

		it("does not fall back to a parent when the app's manifest is broken", async () => {
			await installNext(repo, JSON.stringify({ version: "15.5.24" }));
			await installNext(app, "{ not json");
			expect(await readNextMajorVersion(app, repo)).toBeUndefined();
		});
	});
});
describe("OpenNext configuration preservation", () => {
	let testDir: string;
	const customConfig =
		'import { defineCloudflareConfig } from "@opennextjs/cloudflare";\nexport default defineCloudflareConfig({ enableCacheInterception: false });\n';
	beforeEach(async () => {
		testDir = join(tmpdir(), `nextjs-user-config-${String(Date.now())}`);
		await mkdir(join(testDir, "node_modules/@opennextjs/cloudflare"), {
			recursive: true,
		});
		await mkdir(join(testDir, "node_modules/wrangler"), { recursive: true });
	});
	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});
	async function setup(cache?: "static" | "disabled") {
		await setupNextJsProject({
			workingDir: testDir,
			buildCommandDir: testDir,
			projectDir: testDir,
			packageManager: {
				name: "pnpm",
				installCommand: "pnpm install",
				lockfile: "pnpm-lock.yaml",
			},
			ployConfig: { kind: "nextjs", nextjs: { cache } },
		});
	}
	it("preserves the user's configuration byte for byte", async () => {
		await writeFile(join(testDir, "open-next.config.ts"), customConfig);
		await setup();
		expect(await readFile(join(testDir, "open-next.config.ts"), "utf-8")).toBe(
			customConfig,
		);
	});
	it("upgrades the earlier generated default to the image reader", async () => {
		await writeFile(
			join(testDir, "open-next.config.ts"),
			'// Generated by Ploy. Modified configurations are preserved.\nimport { defineCloudflareConfig } from "@opennextjs/cloudflare";\n\nexport default defineCloudflareConfig({});\n',
		);
		await setup();
		const config = await readFile(
			join(testDir, "open-next.config.ts"),
			"utf-8",
		);
		expect(config).toContain("incrementalCache: prerenderedImages");
		expect(config).not.toContain("enableCacheInterception: true");
	});
	it("preserves modified generated readers rather than trusting their header", async () => {
		await setup();
		const config = `${await readFile(join(testDir, "open-next.config.ts"), "utf-8")}\n// project customization\n`;
		await writeFile(join(testDir, "open-next.config.ts"), config);
		await setup();
		expect(await readFile(join(testDir, "open-next.config.ts"), "utf-8")).toBe(
			config,
		);
		await expect(setup("static")).rejects.toThrow("Remove nextjs.cache");
	});
	it.each(["static", "disabled"] as const)(
		"rejects conflicting %s policy without modifying user configuration",
		async (cache) => {
			await writeFile(join(testDir, "open-next.config.ts"), customConfig);
			await expect(setup(cache)).rejects.toThrow("Remove nextjs.cache");
			expect(
				await readFile(join(testDir, "open-next.config.ts"), "utf-8"),
			).toBe(customConfig);
		},
	);
});

describe("trusted prerender cache methods", () => {
	it("patches request-local context without changing a hard-linked shared store", async () => {
		const root = await mkdtemp(join(tmpdir(), "ploy-method-context-"));
		try {
			const path = join(
				root,
				"node_modules/@opennextjs/cloudflare/dist/cli/templates/init.js",
			);
			await mkdir(dirname(path), { recursive: true });
			const store = join(root, "store.js");
			const original =
				"return cloudflareContextALS.run({ env, ctx, cf: request.cf }, handler);";
			await writeFile(store, original);
			await link(store, path);
			await patchOpenNextRequestContext([root, root]);
			const patched = await readFile(path, "utf-8");
			expect(patched).toContain("ployRequestMethod: request.method");
			expect(await readFile(store, "utf-8")).toBe(original);
			await patchOpenNextRequestContext([root]);
			expect(await readFile(path, "utf-8")).toBe(patched);
			await writeFile(path, "unknown adapter shape");
			await expect(patchOpenNextRequestContext([root])).rejects.toThrow(
				"Unsupported OpenNext request context",
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
	it.each([undefined, "", "get", "POST", "PUT", "GET", "HEAD"])(
		"uses only native safe method %s for generated readers",
		async (method) => {
			const root = await mkdtemp(join(tmpdir(), "ploy-cache-method-"));
			try {
				await mkdir(join(root, "node_modules/@opennextjs/cloudflare"), {
					recursive: true,
				});
				await mkdir(join(root, "node_modules/wrangler"), { recursive: true });
				for (const cache of ["disabled", "static"] as const) {
					await setupNextJsProject({
						workingDir: root,
						projectDir: root,
						buildCommandDir: root,
						packageManager: {
							name: "pnpm",
							installCommand: "pnpm install",
							lockfile: "pnpm-lock.yaml",
						},
						ployConfig: { kind: "nextjs", nextjs: { cache } },
					});
					const config = await readFile(
						join(root, "open-next.config.ts"),
						"utf-8",
					);
					const reader = config.slice(
						config.indexOf("const readCache:"),
						config.indexOf("export default"),
					);
					const get = vi.fn(async (_key: string, namespace?: string) => {
						if (namespace === "composable") {
							throw new Error("unsupported composable");
						}
						return { value: "cached" };
					});
					const read = runInNewContext(
						`${transpileModule(reader, {}).outputText}\n${cache === "static" ? "readStaticCache" : "readCache"};`,
						{
							staticAssetsCache: { get, set() {}, delete() {} },
							getCloudflareContext: () => ({ ployRequestMethod: method }),
						},
					) as (key: string, namespace?: string) => Promise<unknown>;
					for (const namespace of [undefined, "cache", "fetch"]) {
						get.mockClear();
						const safe =
							namespace === "fetch"
								? cache === "static"
								: method === "GET" || method === "HEAD";
						expect(await read("image", namespace)).toEqual(
							safe ? { value: "cached" } : null,
						);
						expect(get).toHaveBeenCalledTimes(safe ? 1 : 0);
					}
					if (cache === "static") {
						await expect(read("image", "composable")).rejects.toThrow(
							"unsupported composable",
						);
					} else {
						expect(await read("image", "composable")).toBeNull();
					}
					if (cache === "static") {
						expect(config).toContain(
							"set: staticAssetsCache.set.bind(staticAssetsCache)",
						);
						expect(config).toContain(
							"delete: staticAssetsCache.delete.bind(staticAssetsCache)",
						);
					}
				}
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);
});

describe("ployHandlersRequirement", () => {
	it("requires handlers when ploy.yaml declares deliveries", () => {
		expect(ployHandlersRequirement({ cron: { TICK: "* * * * *" } }, "")).toBe(
			"ploy.yaml declares cron",
		);
		expect(
			ployHandlersRequirement(
				{ queue: { JOBS: "jobs" }, email: { receive: ["a@b.c"] } },
				"",
			),
		).toBe("ploy.yaml declares queue, email receive");
	});

	it("requires handlers when the file exports them", () => {
		for (const source of [
			"export default { async scheduled(event) {} };",
			"const handlers = { email: async (message) => {} };",
			"export default { auth: { async afterSignIn() {} } };",
			"export default { workflows: { sync } };",
		]) {
			expect(ployHandlersRequirement(null, source)).not.toBeNull();
		}
	});

	it("does not require handlers for unrelated files", () => {
		expect(
			ployHandlersRequirement(
				{ db: { DB: "main" } },
				"export const email: string = 'a'; export function format() {}",
			),
		).toBeNull();
	});
});

describe("Ploy handlers bundle", () => {
	async function buildWithHandlers(
		source: string,
		ployConfig: Parameters<typeof ployHandlersRequirement>[0],
		esbuildExitCode: number,
	) {
		const root = await mkdtemp(join(tmpdir(), "ploy-next-handlers-"));
		try {
			await mkdir(join(root, "dist"));
			await mkdir(join(root, ".next"));
			await mkdir(join(root, ".open-next"));
			await mkdir(join(root, "worker"));
			await writeFile(join(root, "worker/index.ts"), source);
			await writeFile(join(root, "dist/worker.js"), "export default {};");
			await writeFile(join(root, "package.json"), "{}");
			await writeFile(
				join(root, "next.config.mjs"),
				"export default { output: 'standalone' };",
			);
			await writeFile(join(root, ".next/BUILD_ID"), "test-build");
			await writeFile(
				join(root, ".next/prerender-manifest.json"),
				JSON.stringify({ routes: {} }),
			);
			const { execStream } = await import("@/utils/exec-stream.js");
			vi.mocked(execStream).mockClear();
			vi.mocked(execStream).mockImplementation(async (command) =>
				String(command).includes("esbuild")
					? {
							exitCode: esbuildExitCode,
							stdout: "",
							stderr: 'Could not resolve "ipaddr.js"',
						}
					: { exitCode: 0, stdout: "", stderr: "" },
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
					ployConfig,
				},
				"next.config.mjs",
			);
			const esbuild = vi
				.mocked(execStream)
				.mock.calls.find(([command]) => String(command).includes("--bundle"));
			return { result, command: String(esbuild?.[0]) };
		} finally {
			const { execStream } = await import("@/utils/exec-stream.js");
			vi.mocked(execStream).mockImplementation(async () => ({
				exitCode: 0,
				stdout: "",
				stderr: "",
			}));
			await rm(root, { recursive: true, force: true });
		}
	}

	it("resolves packages that only declare a main field", async () => {
		const { result, command } = await buildWithHandlers(
			"export default { async scheduled() {} };",
			null,
			0,
		);
		expect(result.hasHandlers).toBe(true);
		expect(command).toContain("--main-fields=module,main");
	});

	// Regression: a Next.js app whose worker/index.ts failed to bundle deployed
	// as a success without handlers.js, so every cron tick failed with "No
	// scheduled handler found in this deployment".
	it("fails the build when the deployment needs its handlers", async () => {
		await expect(
			buildWithHandlers(
				"export default { async scheduled() {} };",
				{ cron: { TICK: "*/20 * * * * *" } },
				1,
			),
		).rejects.toThrow(
			/Failed to bundle Ploy handlers from worker\/index\.ts, which this deployment needs because ploy\.yaml declares cron/,
		);
	});

	it("only warns when the handlers file is unrelated", async () => {
		const { result } = await buildWithHandlers(
			"export const value = 1;",
			null,
			1,
		);
		expect(result.hasHandlers).toBe(false);
	});
});

describe("Next.js isr cache configuration", () => {
	let testDir: string;
	beforeEach(async () => {
		testDir = await mkdtemp(join(tmpdir(), "nextjs-isr-config-"));
		await mkdir(join(testDir, "node_modules/@opennextjs/cloudflare"), {
			recursive: true,
		});
		await mkdir(join(testDir, "node_modules/wrangler"), { recursive: true });
	});
	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});
	async function setup(cache?: "static" | "disabled" | "isr") {
		await setupNextJsProject({
			workingDir: testDir,
			buildCommandDir: testDir,
			projectDir: testDir,
			packageManager: {
				name: "pnpm",
				installCommand: "pnpm install",
				lockfile: "pnpm-lock.yaml",
			},
			ployConfig:
				cache === undefined
					? { kind: "nextjs" }
					: { kind: "nextjs", nextjs: { cache } },
		});
		return await readFile(join(testDir, "open-next.config.ts"), "utf-8");
	}
	const generatedHeader =
		"// Generated by Ploy. Modified configurations are preserved.\n";
	const legacyConfigs = [
		`${generatedHeader}import { defineCloudflareConfig } from "@opennextjs/cloudflare";

export default defineCloudflareConfig({});
`,
		`${generatedHeader}import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import staticAssetsIncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";

export default defineCloudflareConfig({
  incrementalCache: staticAssetsIncrementalCache,
  enableCacheInterception: true,
});
`,
	];

	// The snapshots are the configs origin/main generates (checked byte for
	// byte when isr was added); isr must never change them.
	it.each([
		["default", undefined],
		["disabled", "disabled"],
		["static", "static"],
	] as const)(
		"generates the %s config exactly as before isr existed",
		async (name, cache) => {
			const config = await setup(cache);
			await expect(config).toMatchFileSnapshot(
				`__snapshots__/open-next-config-${name}.ts.snap`,
			);
			expect(config).not.toMatch(/isr|__PLOY_NEXT_CACHE|\.ploy\//);
			await expect(
				readFile(join(testDir, ".ploy/nextjs-isr-overrides.mjs")),
			).rejects.toThrow();
		},
	);

	it("imports Ploy's overrides from a sibling file, not a package", async () => {
		const config = await setup("isr");
		expect(config.startsWith(generatedHeader)).toBe(true);
		expect(config).toContain(
			'import { createPloyIsrOverrides } from "./.ploy/nextjs-isr-overrides.mjs";',
		);
		expect(config).not.toContain("@meetploy/");
		expect(config).toContain("tagCache,");
		expect(config).toContain("queue,");
		expect(config).toContain("enableCacheInterception: true");
		const overrides = await readFile(
			join(testDir, ".ploy/nextjs-isr-overrides.mjs"),
			"utf-8",
		);
		expect(overrides).toContain("export function createPloyIsrOverrides");
		expect(overrides).not.toMatch(/^import /m);
		expect(
			await readFile(
				join(testDir, ".ploy/nextjs-isr-overrides.d.mts"),
				"utf-8",
			),
		).toContain("export declare function createPloyIsrOverrides");
	});

	it("still recognises every earlier template and switches between modes", async () => {
		const configPath = join(testDir, "open-next.config.ts");
		const isrConfig = await setup("isr");
		const staticConfig = await setup("static");
		const defaultConfig = await setup();
		for (const previous of [
			...legacyConfigs,
			staticConfig,
			defaultConfig,
			isrConfig,
		]) {
			await writeFile(configPath, previous);
			expect(await setup("isr")).toBe(isrConfig);
			await writeFile(configPath, previous);
			expect(await setup("static")).toBe(staticConfig);
			await writeFile(configPath, previous);
			expect(await setup()).toBe(defaultConfig);
		}
	});

	it("refuses isr together with a project-owned OpenNext config", async () => {
		const custom = `import { defineCloudflareConfig } from "@opennextjs/cloudflare";
export default defineCloudflareConfig({});
`;
		await writeFile(join(testDir, "open-next.config.ts"), custom);
		await expect(setup("isr")).rejects.toThrow("Remove nextjs.cache");
		expect(await readFile(join(testDir, "open-next.config.ts"), "utf-8")).toBe(
			custom,
		);
	});

	it("keeps the build-time seed and allows revalidation only for isr", async () => {
		await mkdir(join(testDir, ".next"), { recursive: true });
		await writeFile(
			join(testDir, ".next/prerender-manifest.json"),
			JSON.stringify({
				routes: { "/time": { initialRevalidateSeconds: 60 } },
				dynamicRoutes: { "/post/[id]": { fallbackRevalidate: 30 } },
			}),
		);
		await mkdir(join(testDir, ".open-next/cache/build-id"), {
			recursive: true,
		});
		await writeFile(
			join(testDir, ".open-next/cache/build-id/time.cache"),
			'{"type":"app","html":"seed"}',
		);
		await expect(prepareNextJsStaticCache(testDir)).rejects.toThrow(
			"does not support ISR (/time)",
		);
		await expect(prepareNextJsStaticCache(testDir, "static")).rejects.toThrow(
			"does not support ISR",
		);
		await prepareNextJsStaticCache(testDir, "isr");
		expect(
			await readFile(
				join(
					testDir,
					".open-next/assets/cdn-cgi/_next_cache/build-id/time.cache",
				),
				"utf-8",
			),
		).toBe('{"type":"app","html":"seed"}');
	});

	it.each([
		[undefined, undefined],
		["disabled", undefined],
		["static", undefined],
		["isr", { cache: "isr" }],
	] as const)(
		"records nextjs.cache %s in ploy-manifest.json as %j",
		async (cache, recorded) => {
			const root = await mkdtemp(join(tmpdir(), "ploy-next-manifest-"));
			try {
				await mkdir(join(root, "dist"));
				await mkdir(join(root, ".next"));
				await mkdir(join(root, ".open-next/cache"), { recursive: true });
				await writeFile(join(root, "dist/worker.js"), "export default {};");
				await writeFile(
					join(root, "next.config.mjs"),
					"export default { output: 'standalone' };",
				);
				await writeFile(join(root, ".next/BUILD_ID"), "test-build");
				await writeFile(
					join(root, ".next/prerender-manifest.json"),
					JSON.stringify({ routes: {}, dynamicRoutes: {} }),
				);
				await buildNextJsProject(
					{
						workingDir: root,
						buildCommandDir: root,
						projectDir: root,
						packageManager: {
							name: "pnpm",
							installCommand: "pnpm install",
							lockfile: "pnpm-lock.yaml",
						},
						ployConfig:
							cache === undefined
								? { kind: "nextjs" }
								: { kind: "nextjs", nextjs: { cache } },
					},
					"next.config.mjs",
				);
				const manifest = JSON.parse(
					await readFile(join(root, "dist/ploy-manifest.json"), "utf8"),
				) as Record<string, unknown>;
				expect(Object.keys(manifest).sort()).toEqual(
					recorded
						? ["assets", "mainModule", "nextjs", "version"]
						: ["assets", "mainModule", "version"],
				);
				expect(manifest.nextjs).toEqual(recorded);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);
});
