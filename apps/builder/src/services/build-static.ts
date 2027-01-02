import { addLogEntry } from "@/utils/add-log-entry.js";
import { execStream } from "@/utils/exec-stream.js";

import { logger } from "@meetploy/logger";
import { BuildLogLevel } from "@meetploy/shared/build-enums";

import { checkStaticBuild } from "./static-output.js";

import type { PackageManagerConfig } from "@/utils/lockfile-detector.js";

export interface BuildStaticOptions {
	workingDir: string;
	packageManager: PackageManagerConfig;
	customBuildCommand?: string;
	customOutDir?: string;
	environmentVariables?: Record<string, string>;
	deploymentId?: string;
}

export async function buildStaticProject(
	options: BuildStaticOptions,
): Promise<string> {
	const {
		workingDir,
		packageManager,
		customBuildCommand,
		customOutDir,
		environmentVariables,
		deploymentId,
	} = options;

	const buildCommand =
		customBuildCommand ??
		(packageManager.name === "npm"
			? "npm run build"
			: packageManager.name === "yarn"
				? "yarn run build"
				: "pnpm run build");

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			customBuildCommand
				? `Running custom build command: ${customBuildCommand}...`
				: "Running build...",
		);
	}

	logger.info("Running build", {
		packageManager: packageManager.name,
		customBuildCommand: customBuildCommand,
	});

	const buildStartTime = Date.now();
	const buildResult = await execStream(buildCommand, {
		cwd: workingDir,
		env: {
			...(environmentVariables ?? {}),
			NODE_ENV: "production",
		},
		deploymentId,
		command: buildCommand,
	});

	if (buildResult.exitCode !== 0) {
		throw new Error(`Build failed: ${String(buildResult.stderr)}`);
	}

	const outputDir = await checkStaticBuild(workingDir, customOutDir ?? "out");
	const buildDuration = Date.now() - buildStartTime;
	logger.info("Build completed");

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`Build completed in ${String(buildDuration)}ms`,
			buildCommand,
		);
	}

	return outputDir;
}
