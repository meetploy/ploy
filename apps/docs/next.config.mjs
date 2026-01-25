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
	productionBrowserSourceMaps: true,
	// Force shiki and its dependencies to be bundled inline rather than externally imported
	// This fixes "Failed to load external module shiki-xxx/core" error on Cloudflare Workers
	transpilePackages: ["shiki", "@shikijs/core", "@shikijs/engine-oniguruma"],
	webpack: (config, { isServer }) => {
		if (isServer) {
			config.devtool = "source-map";
		}
		return config;
	},
};

export default withMDX(config);
