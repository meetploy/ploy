import type { NextConfig } from "next";

import { dirname, join } from "path";
import { fileURLToPath } from "url";

// Initialize Ploy bindings for development (non-blocking)
// This only runs during `next dev`, not during `next build`
if (process.env.NODE_ENV === "development") {
	import("@meetploy/start/nextjs").then(({ initPloyForDev }) => {
		initPloyForDev();
	});
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Monorepo root for proper standalone output structure
const monorepoRoot = join(__dirname, "../../");

const config: NextConfig = {
	output: "standalone",
	outputFileTracingRoot: monorepoRoot,
	turbopack: {
		root: monorepoRoot,
	},
};

export default config;
