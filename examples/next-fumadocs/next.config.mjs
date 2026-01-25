import { createMDX } from "fumadocs-mdx/next";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const withMDX = createMDX();

// Monorepo root for proper standalone output structure
const monorepoRoot = join(__dirname, "../../");

/** @type {import("next").NextConfig} */
const config = {
	output: "standalone",
	outputFileTracingRoot: monorepoRoot,
	serverExternalPackages: ["shiki"],
	turbopack: {
		root: monorepoRoot,
	},
};

export default withMDX(config);
