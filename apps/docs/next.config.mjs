import { createMDX } from "fumadocs-mdx/next";
import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const withMDX = createMDX();

/** @type {import("next").NextConfig} */
const config = {
	outputFileTracingRoot: join(__dirname, "../../"),
	// The webpack build doesn't trace @vercel/og's yoga.wasm, which the
	// docs-og image route needs once bundled into the worker.
	outputFileTracingIncludes: {
		"/docs-og/**": ["./node_modules/next/dist/compiled/@vercel/og/yoga.wasm"],
	},
	distDir: process.env.NODE_ENV === "development" ? ".next-dev" : ".next",
	output: "standalone",
	reactStrictMode: true,
	reactCompiler: true,
	// Inlined at build time so the root layout stays static; reading these at
	// request time forced every page to render on demand in the worker.
	env: {
		POSTHOG_KEY: process.env.POSTHOG_KEY ?? "",
		POSTHOG_HOST: process.env.POSTHOG_HOST ?? "",
		// Route handlers run on every request on Ploy, where this file is missing.
		PLOY_SKILL: readFileSync(join(__dirname, "skills/ploy/SKILL.md"), "utf8"),
	},

	// Docs were segmented by product; keep the old flat `/features/*` slugs and
	// the top-level `/configuration` page reachable.
	async redirects() {
		const moved = {
			"/configuration": "/platform/configuration",
			"/quick-start": "/cli/init",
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
			...[".md", ".mdx"].map((extension) => ({
				source: `${source}${extension}`,
				destination: `${destination === "/" ? "/index" : destination}${extension}`,
				permanent: true,
			})),
		]);
	},

	async rewrites() {
		return [
			{
				source: "/:path*.mdx",
				destination: "/llms.mdx/:path*",
			},
			{
				source: "/:path((?!agent-setup/|\\.well-known/).*).md",
				destination: "/llms.mdx/:path",
			},
		];
	},
};

export default withMDX(config);
