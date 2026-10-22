import { existsSync } from "fs";
import { createRequire } from "module";
import { join } from "path";

import { getRunCommand, type PackageManagerName } from "@meetploy/tools/build";

/**
 * Resolves the wrangler binary that ships with @meetploy/cli in the given
 * project. The CLI declares wrangler as a direct dependency, so when a project
 * already depends on @meetploy/cli we can reuse that wrangler instead of
 * installing it into the project on every build.
 *
 * Resolution is anchored on the CLI's package.json (which is always present at
 * `node_modules/@meetploy/cli` for npm/yarn/pnpm) rather than a bare
 * `@meetploy/cli` specifier, because the CLI's `exports` map only exposes the
 * `import` condition and would otherwise be blocked for CommonJS resolution.
 *
 * Returns the absolute path to wrangler's bin entry, or null if @meetploy/cli
 * (or its wrangler) can't be resolved from the project.
 */
export function resolveWranglerFromPloyCli(projectDir: string): string | null {
	const cliPackageJson = join(
		projectDir,
		"node_modules",
		"@meetploy",
		"cli",
		"package.json",
	);

	if (!existsSync(cliPackageJson)) {
		return null;
	}

	try {
		const cliRequire = createRequire(cliPackageJson);
		return cliRequire.resolve("wrangler/bin/wrangler.js");
	} catch {
		return null;
	}
}

export interface WranglerBuildInvocation {
	/** argv (no shell) or shell command passed to execStream */
	exec: string | string[];
	/** human-readable form for logs and the execStream `command` label */
	display: string;
	/** whether wrangler was resolved from @meetploy/cli */
	fromCli: boolean;
}

/**
 * Builds the invocation for `wrangler build`, preferring the wrangler bundled
 * with the project's @meetploy/cli. Falls back to running wrangler through the
 * project's package manager when @meetploy/cli isn't installed.
 */
export function resolveWranglerBuild(
	projectDir: string,
	packageManager: PackageManagerName,
): WranglerBuildInvocation {
	const cliWrangler = resolveWranglerFromPloyCli(projectDir);
	if (cliWrangler) {
		return {
			exec: ["node", cliWrangler, "build"],
			display: `node ${cliWrangler} build`,
			fromCli: true,
		};
	}

	const command = getRunCommand(packageManager, "wrangler build");
	return { exec: command, display: command, fromCli: false };
}
