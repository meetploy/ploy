import { defineConfig } from "tsup";

export default defineConfig({
	entry: {
		index: "src/index.ts",
	},
	format: ["esm"],
	target: "node22",
	platform: "node",
	// tsup always injects `baseUrl`, which TypeScript 6 reports as deprecated.
	dts: { compilerOptions: { ignoreDeprecations: "6.0" } },
	clean: true,
	sourcemap: false,
	splitting: false,
	// Bundle the private workspace packages this plugin reuses so the published
	// package is self-contained.
	noExternal: ["@meetploy/tools", "@meetploy/tools/cli", "@meetploy/shared"],
	// Keep published/runtime dependencies and the host toolchain external.
	external: [
		"vite",
		"@meetploy/vite-plugin",
		"@cloudflare/vite-plugin",
		"wrangler",
		"miniflare",
		"esbuild",
		"yaml",
	],
	treeshake: true,
	// Support any dynamic requires inside bundled dependencies under ESM output.
	banner: {
		js: 'import { createRequire } from "module"; const require = createRequire(import.meta.url);',
	},
});
