import { createMDX } from "fumadocs-mdx/next";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const withMDX = createMDX();

/** @type {import("next").NextConfig} */
const config = {
	outputFileTracingRoot: join(__dirname, "../../"),
	distDir: process.env.NODE_ENV === "development" ? ".next-dev" : ".next",
	output: "standalone",
	reactStrictMode: true,
	reactCompiler: true,
	// Force shiki and its dependencies to be bundled inline rather than externally imported
	// This fixes "Failed to load external module shiki-xxx/core" error on Cloudflare Workers
	transpilePackages: ["shiki", "@shikijs/core", "@shikijs/engine-oniguruma"],

	// Docs were segmented by product; keep the old flat `/features/*` slugs and
	// the top-level `/configuration` page reachable.
	async redirects() {
		const moved = {
			"/configuration": "/platform/configuration",
			"/features": "/",
			"/features/workers": "/workers",
			"/features/cron": "/workers/cron",
			"/features/timers": "/workers/timers",
			"/features/state": "/workers/state",
			"/features/cache": "/workers/cache",
			"/features/file-storage": "/workers/file-storage",
			"/features/db": "/databases",
			"/features/queues": "/queues",
			"/features/workflows": "/workflows",
			"/features/ai": "/ai",
			"/features/auth": "/auth",
			"/features/sandboxes": "/sandboxes",
			"/features/ploy-git": "/platform/ploy-git",
			"/features/move-source": "/platform/move-source",
			"/features/env-vars": "/platform/env-vars",
			"/features/skew-protection": "/platform/skew-protection",
			"/features/monorepos": "/platform/monorepos",
			"/features/deploy-to-ploy": "/platform/deploy-to-ploy",
		};
		return Object.entries(moved).flatMap(([source, destination]) => [
			{ source, destination, permanent: true },
			{
				source: `${source}.mdx`,
				destination: `${destination === "/" ? "/index" : destination}.mdx`,
				permanent: true,
			},
		]);
	},

	async rewrites() {
		return [
			{
				source: "/:path*.mdx",
				destination: "/llms.mdx/:path*",
			},
		];
	},
};

export default withMDX(config);
