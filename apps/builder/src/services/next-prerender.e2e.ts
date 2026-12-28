import { execFile } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { expect, it } from "vitest";

import { getChildEnvironment } from "@/utils/exec-stream.js";

import { resolveOpenNextCli } from "./next-prerender-layout.js";
import { populateImmutableImageCache } from "./next-prerender.js";

// Pinned independently of the repo's own apps so dependency bumps cannot
// silently change which adapter contract these fixtures exercise.
const pinnedFlatKeyNext = "16.3.0";
const pinnedLegacyAdapter = "1.17.3";
const pinnedModernAdapter = "1.20.10";
const fixtureSupportPackages = [
	"react",
	"react-dom",
	"typescript",
	"@types/react",
	"@types/node",
] as const;

function supportPackageRoot(
	fromRepository: NodeJS.Require,
	name: string,
): string {
	return dirname(fromRepository.resolve(`${name}/package.json`));
}

async function installPinnedFixture(
	app: string,
	fromRepository: NodeJS.Require,
	pinned: Record<string, string>,
): Promise<void> {
	const dependencies: Record<string, string> = { ...pinned };
	for (const name of fixtureSupportPackages) {
		const manifest = JSON.parse(
			await readFile(
				join(supportPackageRoot(fromRepository, name), "package.json"),
				"utf8",
			),
		) as { version: string };
		dependencies[name] = manifest.version;
	}
	const manifestPath = join(app, "package.json");
	const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<
		string,
		unknown
	>;
	await writeFile(
		manifestPath,
		JSON.stringify({ ...manifest, dependencies }, null, "\t"),
	);
	await exec(
		"pnpm",
		[
			"install",
			"--ignore-workspace",
			"--ignore-scripts",
			"--prefer-offline",
			"--config.lockfile=false",
			"--config.auto-install-peers=false",
			"--config.strict-peer-dependencies=false",
			"--config.minimum-release-age=0",
		],
		{
			cwd: app,
			env: { ...process.env, CI: "true" },
			timeout: 180_000,
			maxBuffer: 10 * 1024 * 1024,
		},
	);
	for (const [name, version] of Object.entries(pinned)) {
		const installed = JSON.parse(
			await readFile(join(app, "node_modules", name, "package.json"), "utf8"),
		) as { version: string };
		expect(installed.version).toBe(version);
	}
}

const exec = promisify(execFile);
const repository = resolve(import.meta.dirname, "../../../..");
const png =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a14sAAAAASUVORK5CYII=";

async function verifyPinnedAdapterOutput(legacy: boolean, flatModern = false) {
	const root = await mkdtemp(join(repository, ".next-prerender-e2e-"));
	const app = join(root, "apps/web");
	async function put(path: string, content: string) {
		const target = join(root, path);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, content);
	}
	try {
		await put(
			"package.json",
			JSON.stringify({
				private: true,
				type: "module",
				scripts: { build: "pnpm --dir apps/web build" },
			}),
		);
		await put(
			"apps/web/package.json",
			JSON.stringify({
				private: true,
				type: "module",
				scripts: { build: "next build" },
			}),
		);
		await installFixtureDependencies(app, legacy, flatModern);
		await put(
			"apps/web/next.config.mjs",
			`export default { output: "standalone", outputFileTracingRoot: ${JSON.stringify(repository)}, generateBuildId: async () => "synthetic-next-build", deploymentId: "synthetic-deployment" };`,
		);
		await put(
			"apps/web/open-next.config.ts",
			'import { defineCloudflareConfig } from "@opennextjs/cloudflare"; export default defineCloudflareConfig({});',
		);
		await put(
			"apps/web/wrangler.json",
			JSON.stringify({
				name: "synthetic-cache-test",
				main: ".open-next/worker.js",
				compatibility_date: "2026-01-01",
				compatibility_flags: ["nodejs_compat"],
				assets: { binding: "ASSETS", directory: ".open-next/assets" },
			}),
		);
		await put(
			"apps/web/app/layout.tsx",
			"export default function Layout({children}:{children:React.ReactNode}) { return <html><body>{children}</body></html>; }",
		);
		await put(
			"apps/web/app/page.tsx",
			"export default function Page() { return <p>Synthetic fixture</p>; }",
		);
		const handler = `export const dynamic = "force-static"; export function GET() { return new Response(Buffer.from("${png}", "base64"), { headers: { "content-type": "image/png" } }); }`;
		await put("apps/web/app/about/opengraph-image/route.ts", handler);
		await put(
			"apps/web/app/docs-og/[section]/image.png/route.ts",
			`export function generateStaticParams() { return [{ section: "start" }, { section: "hello world" }]; } ${handler}`,
		);
		const options = {
			env: getChildEnvironment({ NEXT_TELEMETRY_DISABLED: "1" }),
			timeout: 180_000,
			maxBuffer: 10 * 1024 * 1024,
		};
		await exec("pnpm", ["build"], { ...options, cwd: root });
		const cli = await resolveOpenNextCli(app);
		if (legacy || flatModern) {
			const compiler = createRequire(cli).resolve(
				"@opennextjs/aws/build/createAssets.js",
			);
			await put(
				"compile-cache.mjs",
				`import { createCacheAssets } from ${JSON.stringify(pathToFileURL(compiler).href)}; createCacheAssets(${JSON.stringify({ appBuildOutputPath: app, outputDir: join(app, ".open-next"), monorepoRoot: repository, nextVersion: "16.3.0", config: { dangerous: { disableTagCache: true } } })});`,
			);
			await exec(process.execPath, [join(root, "compile-cache.mjs")], {
				...options,
				cwd: app,
			});
		} else {
			await exec(process.execPath, [cli, "build", "--skipNextBuild"], {
				...options,
				cwd: app,
			});
		}
		const buildId = (
			await readFile(join(app, ".next/BUILD_ID"), "utf8")
		).trim();
		if (!legacy && !flatModern) {
			expect(buildId).toBe("synthetic-next-build");
		}
		expect(buildId).not.toBe("synthetic-deployment");
		const serverFiles = JSON.parse(
			await readFile(join(app, ".next/required-server-files.json"), "utf8"),
		) as { config: { deploymentId: string } };
		expect(serverFiles.config.deploymentId).toBe("synthetic-deployment");
		expect(await populateImmutableImageCache(app)).toBe(3);
		for (const route of [
			"/about/opengraph-image",
			"/docs-og/start/image.png",
			"/docs-og/hello world/image.png",
		]) {
			const meta = JSON.parse(
				await readFile(join(app, `.next/server/app${route}.meta`), "utf8"),
			) as { routeCache: { key: string } };
			if (flatModern) {
				expect(meta.routeCache).toBeUndefined();
			}
			const key = legacy || flatModern ? route : meta.routeCache.key;
			if (!legacy && !flatModern) {
				expect(key).toMatch(/^\/route-cache\/APP_ROUTE\/[a-f0-9]{64}\/\$\//);
			}
			const relative = `${legacy ? buildId : "synthetic-deployment"}${key}.cache`;
			const staged = await readFile(
				join(app, ".open-next/assets/cdn-cgi/_next_cache", relative),
				"utf8",
			);
			expect(staged).toBe(
				await readFile(join(app, ".open-next/cache", relative), "utf8"),
			);
			const cached = JSON.parse(staged) as { type: string; body: string };
			expect(cached.type).toBe("route");
			expect(Buffer.from(cached.body, "base64")).toEqual(
				Buffer.from(png, "base64"),
			);
			const provider = resolve(
				dirname(cli),
				"../../dist/api/overrides/incremental-cache/static-assets-incremental-cache.js",
			);
			await put(
				"read-cache.mjs",
				`import cache from ${JSON.stringify(pathToFileURL(provider).href)}; import { readFile } from "node:fs/promises"; import { join } from "node:path"; import assert from "node:assert/strict"; process.env.NEXT_BUILD_ID=${JSON.stringify(buildId)}; process.env.OPEN_NEXT_BUILD_ID="synthetic-deployment"; globalThis[Symbol.for("__cloudflare-context__")]={env:{ASSETS:{fetch:async(url)=>new Response(await readFile(join(${JSON.stringify(join(app, ".open-next/assets"))}, decodeURIComponent(new URL(url).pathname))))}}}; const result=await cache.get(${JSON.stringify(key)}, "cache"); assert.equal(result.value.type,"route"); assert.equal(result.value.body,${JSON.stringify(png)});`,
			);
			await exec(process.execPath, [join(root, "read-cache.mjs")], {
				...options,
				cwd: app,
			});
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}
it(
	"stages real pinned Next.js 16 monorepo/custom-build adapter output at the runtime namespace",
	verifyAdapterOutput,
	240_000,
);
async function verifyAdapterOutput() {
	await verifyPinnedAdapterOutput(false);
}
it("stages real pinned legacy adapter output at BUILD_ID despite a distinct deployment ID", async () => {
	await verifyPinnedAdapterOutput(true);
}, 420_000);
async function installFixtureDependencies(
	app: string,
	legacy: boolean,
	flatModern: boolean,
): Promise<void> {
	const fromRepository = createRequire(
		join(repository, "examples/nextjs-proxy/package.json"),
	);
	if (legacy || flatModern) {
		await installPinnedFixture(app, fromRepository, {
			next: pinnedFlatKeyNext,
			"@opennextjs/cloudflare": legacy
				? pinnedLegacyAdapter
				: pinnedModernAdapter,
		});
		return;
	}
	const nextRoot = dirname(fromRepository.resolve("next/package.json"));
	const dependencies: Record<string, string> = {
		next: nextRoot,
		"@opennextjs/cloudflare": resolve(
			dirname(fromRepository.resolve("@opennextjs/cloudflare")),
			"../..",
		),
	};
	for (const name of fixtureSupportPackages) {
		dependencies[name] = supportPackageRoot(fromRepository, name);
	}
	for (const [name, target] of Object.entries(dependencies)) {
		const link = join(app, "node_modules", name);
		await mkdir(dirname(link), { recursive: true });
		await symlink(target, link, "dir");
	}
	await mkdir(join(app, "node_modules/.bin"), { recursive: true });
	await symlink(
		join(nextRoot, "dist/bin/next"),
		join(app, "node_modules/.bin/next"),
	);
}
it("stages modern pinned cache compiler flat keys for shipping Next.js 16.3.0", async () => {
	await verifyPinnedAdapterOutput(false, true);
}, 420_000);
