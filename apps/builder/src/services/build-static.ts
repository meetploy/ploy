import { join } from "path";

import { addLogEntry } from "@/utils/add-log-entry.js";
import { execStream } from "@/utils/exec-stream.js";

import { DeploymentLogLevel } from "@meetploy/db";
import { logger } from "@meetploy/logger";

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

	const buildCommand = customBuildCommand
		? customBuildCommand
		: packageManager.name === "npm"
			? "npm run build"
			: packageManager.name === "yarn"
				? "yarn run build"
				: "pnpm run build";

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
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
			...(environmentVariables || {}),
			NODE_ENV: "production",
		},
		deploymentId,
		command: buildCommand,
	});

	if (buildResult.exitCode !== 0) {
		throw new Error(`Build failed: ${buildResult.stderr}`);
	}

	const buildDuration = Date.now() - buildStartTime;
	logger.info("Build completed");

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			`Build completed in ${buildDuration}ms`,
			buildCommand,
		);
	}

	return join(workingDir, customOutDir || "out");
}
