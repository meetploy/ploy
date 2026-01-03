import { createMDX } from "fumadocs-mdx/next";

import type { NextConfig } from "next";

const config: NextConfig = {
	output: "standalone",
	reactCompiler: true,
	serverExternalPackages: ["shiki"],
};

const withMDX = createMDX();

export default withMDX(config);
