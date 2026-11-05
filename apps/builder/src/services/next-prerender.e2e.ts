import { execFile } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { expect, it } from "vitest";

import { populateImmutableImageCache } from "./next-prerender.js";

const exec = promisify(execFile);
const repository = resolve(import.meta.dirname, "../../../..");
const png =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a14sAAAAASUVORK5CYII=";

async function verifyAdapterOutput() {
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
		await symlink(
			join(repository, "examples/nextjs-proxy/node_modules"),
			join(app, "node_modules"),
			"dir",
		);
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
			env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
			timeout: 180_000,
			maxBuffer: 10 * 1024 * 1024,
		};
		await exec("pnpm", ["build"], { ...options, cwd: root });
		await exec(
			"pnpm",
			["exec", "opennextjs-cloudflare", "build", "--skipNextBuild"],
			{ ...options, cwd: app },
		);
		expect(await readFile(join(app, ".next/BUILD_ID"), "utf8")).toBe(
			"synthetic-next-build",
		);
		expect(await populateImmutableImageCache(app)).toBe(3);
		for (const route of [
			"/about/opengraph-image",
			"/docs-og/start/image.png",
			"/docs-og/hello world/image.png",
		]) {
			const meta = JSON.parse(
				await readFile(join(app, `.next/server/app${route}.meta`), "utf8"),
			) as { routeCache: { key: string } };
			const key = meta.routeCache.key;
			expect(key).toMatch(/^\/route-cache\/APP_ROUTE\/[a-f0-9]{64}\/\$\//);
			const relative = `synthetic-deployment${key}.cache`;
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
