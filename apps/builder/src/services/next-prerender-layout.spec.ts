import { execFileSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
	symlink,
	rename,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { execStream } from "@/utils/exec-stream.js";

import { buildNextJsProject } from "./build-nextjs.js";
import {
	resolveOpenNextCli,
	resolvePrerenderCacheLayout,
} from "./next-prerender-layout.js";
import { populateImmutableImageCache } from "./next-prerender.js";

vi.mock("@/utils/exec-stream.js", () => ({
	execStream: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
}));
let root: string;
async function put(path: string, value: unknown) {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(
		path,
		typeof value === "string" ? value : JSON.stringify(value),
	);
}
async function adapter(
	dir: string,
	cf = "1.20.10",
	aws = "4.1.9",
	next = "16.4.0",
) {
	const modules = join(dir, "node_modules");
	const cfRoot = join(modules, "@opennextjs/cloudflare");
	await put(join(cfRoot, "package.json"), {
		name: "@opennextjs/cloudflare",
		version: cf,
		main: "dist/api/index.js",
		bin: { "opennextjs-cloudflare": "dist/cli/index.js" },
		dependencies: { "@opennextjs/aws": aws },
	});
	await put(join(cfRoot, "dist/api/index.js"), "export {};\n");
	await put(
		join(cfRoot, "dist/cli/index.js"),
		"throw new Error('synthetic CLI is not executed');\n",
	);
	const awsRoot = join(cfRoot, "node_modules/@opennextjs/aws");
	await put(join(awsRoot, "package.json"), {
		name: "@opennextjs/aws",
		version: aws,
		exports: { "./build/createAssets.js": "./dist/build/createAssets.js" },
	});
	await put(join(awsRoot, "dist/build/createAssets.js"), "export {};\n");
	await put(join(modules, "next/package.json"), {
		name: "next",
		version: next,
	});
}
async function initialize() {
	root = await realpath(
		await mkdtemp(join(tmpdir(), "ploy-adapter-contract-")),
	);
	vi.clearAllMocks();
}
beforeEach(initialize);
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});
it.each([
	["1.17.3", "3.9.16", "16.3.0", false, false],
	["1.20.10", "4.1.9", "16.3.0", true, false],
	["1.20.10", "4.1.9", "16.3.8", true, true],
	["1.20.10", "4.1.9", "16.4.0", true, true],
	["1.20.10", "4.1.9", "15.5.26", true, false],
	["1.20.10", "4.1.9", "15.5.27", true, true],
	["1.20.10", "4.1.9", "16.0.0", true, false],
] as const)(
	"matches audited compiler/runtime %s/%s with Next %s",
	async (cf, aws, next, deploymentNamespace, scopedKeys) => {
		await adapter(root, cf, aws, next);
		expect(await resolvePrerenderCacheLayout(root)).toEqual({
			deploymentNamespace,
			scopedKeys,
		});
	},
);
it.each([
	["1.17.3", "4.1.9"],
	["1.20.10", "3.9.16"],
	["1.21.0", "4.1.9"],
])("rejects unsupported/mismatched pair %s/%s", async (cf, aws) => {
	await adapter(root, cf, aws);
	await expect(resolvePrerenderCacheLayout(root)).rejects.toThrow(
		"Unsupported OpenNext prerender cache contract",
	);
});
it("rejects legacy adapter paired with scoped Next metadata", async () => {
	await adapter(root, "1.17.3", "3.9.16", "16.4.0");
	await expect(resolvePrerenderCacheLayout(root)).rejects.toThrow(
		"Unsupported legacy OpenNext adapter",
	);
});
it.each([true, false])(
	"selects the app-local package and its own compiler despite root decoys (%s)",
	async (modern) => {
		await adapter(
			root,
			modern ? "1.17.3" : "1.20.10",
			modern ? "3.9.16" : "4.1.9",
			"16.3.0",
		);
		const app = join(root, "apps/web");
		await adapter(
			app,
			modern ? "1.20.10" : "1.17.3",
			modern ? "4.1.9" : "3.9.16",
			modern ? "16.4.0" : "16.3.0",
		);
		expect(await resolvePrerenderCacheLayout(app)).toEqual({
			deploymentNamespace: modern,
			scopedKeys: modern,
		});
		expect(await resolveOpenNextCli(app)).toBe(
			join(app, "node_modules/@opennextjs/cloudflare/dist/cli/index.js"),
		);
	},
);
it.each([false, true])(
	"stages only the exact compiler key and namespace (modern=%s)",
	async (modern) => {
		await adapter(
			root,
			modern ? "1.20.10" : "1.17.3",
			modern ? "4.1.9" : "3.9.16",
			modern ? "16.4.0" : "16.3.0",
		);
		const route = "/about/opengraph-image";
		const opaque = `/route-cache/APP_ROUTE/${"a".repeat(64)}/$${route}`;
		const namespace = modern ? "deployment" : "build";
		const key = modern ? opaque : route;
		await put(join(root, ".next/BUILD_ID"), "build");
		await put(join(root, ".next/required-server-files.json"), {
			config: { deploymentId: "deployment" },
		});
		await put(join(root, ".next/prerender-manifest.json"), {
			routes: { [route]: { initialRevalidateSeconds: false } },
		});
		await put(join(root, `.next/server/app${route}.meta`), {
			status: 200,
			headers: { "content-type": "image/png" },
			routeCache: { key: opaque },
		});
		const cache = { type: "route", body: "c3ludGhldGlj" };
		await put(join(root, `.open-next/cache/${namespace}${key}.cache`), cache);
		expect(await populateImmutableImageCache(root)).toBe(1);
		expect(
			JSON.parse(
				await readFile(
					join(
						root,
						`.open-next/assets/cdn-cgi/_next_cache/${namespace}${key}.cache`,
					),
					"utf8",
				),
			),
		).toEqual(cache);
		await rm(join(root, `.open-next/cache/${namespace}${key}.cache`));
		await put(
			join(
				root,
				`.open-next/cache/${modern ? "build" : "deployment"}${modern ? route : opaque}.cache`,
			),
			cache,
		);
		await expect(populateImmutableImageCache(root)).rejects.toMatchObject({
			code: "ENOENT",
		});
	},
);
it("executes exact Node argv rather than a same-named script/bin wrapper", async () => {
	await adapter(root);
	await put(join(root, "package.json"), {
		scripts: { "opennextjs-cloudflare": "echo decoy" },
	});
	await put(
		join(root, "node_modules/.bin/opennextjs-cloudflare"),
		"echo decoy",
	);
	await put(join(root, "dist/worker.js"), "export default {};\n");
	await put(join(root, "next.config.mjs"), "export default {};\n");
	await put(join(root, ".next/prerender-manifest.json"), { routes: {} });
	await mkdir(join(root, ".open-next"));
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
		},
		"next.config.mjs",
	);
	expect(vi.mocked(execStream).mock.calls[0][0]).toEqual([
		process.execPath,
		await resolveOpenNextCli(root),
		"build",
	]);
});

it("rejects a compiler override that disagrees with the runtime package dependency", async () => {
	await adapter(root);
	await put(
		join(
			root,
			"node_modules/@opennextjs/cloudflare/node_modules/@opennextjs/aws/package.json",
		),
		{
			name: "@opennextjs/aws",
			version: "3.9.16",
			exports: { "./build/createAssets.js": "./dist/build/createAssets.js" },
		},
	);
	await expect(resolvePrerenderCacheLayout(root)).rejects.toThrow(
		"Unsupported OpenNext prerender cache contract",
	);
});
it("does not inspect or constrain adapters for Pages/no-eligible-image builds", async () => {
	await put(join(root, ".next/prerender-manifest.json"), { routes: {} });
	expect(await populateImmutableImageCache(root)).toBe(0);
});
it.each(["16.4.0-canary.1", "latest", "16.4", "invalid"])(
	"rejects an unaudited Next package version %s",
	async (version) => {
		await adapter(root, "1.20.10", "4.1.9", version);
		await expect(resolvePrerenderCacheLayout(root)).rejects.toThrow(
			"Unsupported Next.js prerender cache version",
		);
	},
);

it("canonicalizes symlinked packages before resolving the compiler under --preserve-symlinks", async () => {
	const store = join(root, "store");
	await adapter(store);
	const app = join(root, "apps/web");
	await mkdir(join(app, "node_modules/@opennextjs"), { recursive: true });
	await symlink(
		join(store, "node_modules/@opennextjs/cloudflare"),
		join(app, "node_modules/@opennextjs/cloudflare"),
		"dir",
	);
	await put(join(app, "node_modules/next/package.json"), {
		name: "next",
		version: "16.4.0",
	});
	const script = await preserveSymlinksScript(root, app);
	const output = execFileSync(
		process.execPath,
		[
			"--preserve-symlinks",
			"--experimental-strip-types",
			"--input-type=module",
			"--eval",
			script,
		],
		{ encoding: "utf8" },
	);
	expect(JSON.parse(output)).toEqual({
		deploymentNamespace: true,
		scopedKeys: true,
	});
});
async function preserveSymlinksScript(
	root: string,
	app: string,
): Promise<string> {
	// Model pnpm's physical sibling dependency, not an own nested node_modules fallback.
	await rename(
		join(
			root,
			"store/node_modules/@opennextjs/cloudflare/node_modules/@opennextjs/aws",
		),
		join(root, "store/node_modules/@opennextjs/aws"),
	);
	return `import { resolvePrerenderCacheLayout } from ${JSON.stringify(new URL("./next-prerender-layout.ts", import.meta.url).href)}; console.log(JSON.stringify(await resolvePrerenderCacheLayout(${JSON.stringify(app)})));`;
}

it("uses modern flat keys for Next 16.3.0 even if opaque metadata is supplied", async () => {
	await adapter(root, "1.20.10", "4.1.9", "16.3.0");
	const route = "/about/opengraph-image";
	await put(join(root, ".next/BUILD_ID"), "build");
	await put(join(root, ".next/required-server-files.json"), {
		config: { deploymentId: "deployment" },
	});
	await put(join(root, ".next/prerender-manifest.json"), {
		routes: { [route]: { initialRevalidateSeconds: false } },
	});
	await put(join(root, `.next/server/app${route}.meta`), {
		status: 200,
		headers: { "content-type": "image/png" },
		routeCache: { key: `/route-cache/APP_ROUTE/${"a".repeat(64)}/$${route}` },
	});
	const cache = { type: "route", body: "c3ludGhldGlj" };
	await put(join(root, `.open-next/cache/deployment${route}.cache`), cache);
	expect(await populateImmutableImageCache(root)).toBe(1);
	expect(
		JSON.parse(
			await readFile(
				join(
					root,
					`.open-next/assets/cdn-cgi/_next_cache/deployment${route}.cache`,
				),
				"utf8",
			),
		),
	).toEqual(cache);
});

it("uses the audited modern scoped-key contract with Next 16.4.3", async () => {
	await adapter(root, "1.20.10", "4.1.9", "16.4.3");
	expect(await resolvePrerenderCacheLayout(root)).toEqual({
		deploymentNamespace: true,
		scopedKeys: true,
	});
});
