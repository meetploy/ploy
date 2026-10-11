import { dirname, join } from "path";
import { fileURLToPath } from "url";

const monorepoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../");

/** @type {import("next").NextConfig} */
const config = {
	output: "standalone",
	outputFileTracingRoot: monorepoRoot,
	turbopack: {
		root: monorepoRoot,
	},
};

export default config;
