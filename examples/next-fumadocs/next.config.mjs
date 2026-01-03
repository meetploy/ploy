import { createMDX } from "fumadocs-mdx/next";
import { dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const withMDX = createMDX();

/** @type {import("next").NextConfig} */
const config = {
	output: 'standalone',
	serverExternalPackages: ["shiki"],
	turbopack: {
		root: __dirname,
	},
};

export default withMDX(config);
