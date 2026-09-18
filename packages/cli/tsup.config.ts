import {
	cpSync,
	existsSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { defineConfig } from "tsup";

export default defineConfig({
	entry: {
		index: "src/index.ts",
		dev: "src/dev.ts",
		"generate-agent-files": "src/generate-agent-files.ts",
	},
	format: ["esm"],
	target: "node22",
	platform: "node",
	dts: true,
	clean: true,
	sourcemap: false,
	splitting: false, // Disable code splitting to avoid chunk issues
	// Bundle specific @meetploy/* workspace packages that are actually needed
	noExternal: [
		"@meetploy/emulator",
		"@meetploy/nextjs/dev-cache",
		"@meetploy/tools",
		"@meetploy/tools/cli",
		"@meetploy/shared",
		"@meetploy/types",
	],
	// Keep external: native modules and large dependencies
	external: [
		// Native modules
		"workerd",
		// Large dependencies that should remain as npm dependencies
		"hono",
		"@hono/node-server",
		"esbuild",
		"chokidar",
		"yaml",
	],
	treeshake: true,
	// Add createRequire for native modules
	banner: {
		js: 'import { createRequire } from "module"; const require = createRequire(import.meta.url);',
	},
	// Post-build fixups and copy runtime assets
	async onSuccess() {
		// Add shebang to index.js (suppress ExperimentalWarning for node:sqlite)
		const indexPath = join("dist", "index.js");
		const content = readFileSync(indexPath, "utf-8");
		const shebang =
			"#!/usr/bin/env -S node --disable-warning=ExperimentalWarning";
		if (!content.startsWith("#!")) {
			writeFileSync(indexPath, shebang + "\n" + content);
		}

		// Fix node:sqlite imports — esbuild strips the node: prefix from
		// built-in modules, but node:sqlite only works with the prefix
		for (const file of ["dev.js", "index.js"]) {
			const filePath = join("dist", file);
			if (existsSync(filePath)) {
				const fileContent = readFileSync(filePath, "utf-8");
				if (
					fileContent.includes("from 'sqlite'") ||
					fileContent.includes('from "sqlite"')
				) {
					writeFileSync(
						filePath,
						fileContent.replace(/from ['"]sqlite['"]/g, "from 'node:sqlite'"),
					);
				}
			}
		}

		// Copy dashboard-dist from emulator package
		const emulatorDashboardPath = join(
			"..",
			"emulator",
			"dist",
			"dashboard-dist",
		);
		const destPath = join("dist", "dashboard-dist");

		if (existsSync(emulatorDashboardPath)) {
			// Remove existing dashboard-dist to avoid nested directory issues
			if (existsSync(destPath)) {
				rmSync(destPath, { recursive: true });
			}
			cpSync(emulatorDashboardPath, destPath, { recursive: true });
			console.log("Copied dashboard-dist to dist/");
		} else {
			console.warn(
				"Warning: dashboard-dist not found in emulator package. Dashboard will not be available.",
			);
		}

		cpSync("docs", join("dist", "docs"), { recursive: true });
	},
});
