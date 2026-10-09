import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const result = await build({
	entryPoints: [fileURLToPath(new URL("./main.ts", import.meta.url))],
	outfile: "dist/agent/build-agent.cjs",
	bundle: true,
	platform: "node",
	format: "cjs",
	target: "node20",
	metafile: true,
	alias: {
		"@meetploy/logger": fileURLToPath(new URL("./logger.ts", import.meta.url)),
	},
});
for (const path of Object.keys(result.metafile.inputs)) {
	if (
		/packages\/(db|cache)\/|node_modules\/(@aws-sdk|pg|ioredis)\//.test(path)
	) {
		throw new Error(`Forbidden build-agent dependency: ${path}`);
	}
}
