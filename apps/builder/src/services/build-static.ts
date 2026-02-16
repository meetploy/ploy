import { join } from "path";

import { addLogEntry as _addLogEntry } from "@/utils/add-log-entry.js";
import {
	execStream as _execStream,
	type ExecStreamResult,
} from "@/utils/exec-stream.js";

import { BuildLogLevel } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { PackageManagerConfig } from "@/utils/lockfile-detector.js";

const addLogEntry = _addLogEntry as (
	deploymentId: string,
	level: BuildLogLevel,
	message: string,
	command?: string,
) => void;

interface ExecStreamOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	deploymentId?: string;
	command?: string;
}

const execStream = _execStream as (
	command: string | string[],
	options?: ExecStreamOptions,
) => Promise<ExecStreamResult>;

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
			BuildLogLevel.INFO,
			`Build completed in ${buildDuration}ms`,
			buildCommand,
		);
	}

	return join(workingDir, customOutDir || "out");
}
