import { join } from "path";

import { withContentCollections } from "@content-collections/next";

import type { NextConfig } from "next";

const nextConfig: NextConfig = {
	outputFileTracingRoot: join(__dirname, "../../"),
	distDir: process.env.NODE_ENV === "development" ? ".next-dev" : ".next",
	output: "standalone",
	productionBrowserSourceMaps: true,
	// experimental: {
	// 	typedRoutes: true,
	// 	clientSegmentCache: true,
	// 	devtoolSegmentExplorer: true,
	// 	globalNotFound: true,
	// },
	webpack: (config, { isServer }) => {
		if (isServer) {
			config.devtool = "source-map";
		}
		return config;
	},
	async headers() {
		// Marketing pages are rendered per request because the app reads its
		// configuration from the runtime environment, but their HTML is the same
		// for every visitor. Without this header Next.js marks them
		// `private, no-store`, so no CDN or shared cache can ever hold them.
		const cacheControl = {
			key: "Cache-Control",
			value: "public, max-age=0, s-maxage=300, stale-while-revalidate=3600",
		};

		return [
			"/",
			"/pricing",
			"/about",
			"/features/:path*",
			"/compare/:path*",
			"/alternatives/:path*",
			"/blog/:path*",
			"/changelog/:path*",
			"/legal/:path*",
			"/deploy/:path*",
			"/use-cases/:path*",
			"/learn/:path*",
		].map((source) => ({ source, headers: [cacheControl] }));
	},
	async rewrites() {
		// Markdown mirrors for AI agents: /features/database.md and friends are
		// served by one route handler, listed in /llms.txt.
		return [
			{
				source:
					"/:section(features|compare|alternatives|blog|deploy|use-cases|learn)/:slug.md",
				destination: "/md/:section/:slug",
			},
			{
				source: "/:section(deploy|use-cases|learn).md",
				destination: "/md/:section",
			},
		];
	},
	async redirects() {
		return [
			{
				source: "/docs",
				destination: "https://docs.meetploy.com",
				permanent: true,
			},
			{
				source: "/discord",
				destination: "https://discord.gg/3u7jpXf36B",
				permanent: true,
			},
			{
				source: "/github",
				destination: "https://github.com/meetploy/ploy",
				permanent: true,
			},
			{
				source: "/twitter",
				destination: "https://x.com/ploy",
				permanent: true,
			},
		];
	},
};

// withContentCollections must be the outermost plugin
export default withContentCollections(nextConfig);
