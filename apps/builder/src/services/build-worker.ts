import { access, readdir, writeFile } from "fs/promises";
import { join } from "path";

import { addLogEntry } from "@/utils/add-log-entry.js";
import { execStream } from "@/utils/exec-stream.js";

import { DeploymentLogLevel } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { PackageManagerConfig } from "@/utils/lockfile-detector.js";

export interface BuildSimpleWorkerOptions {
	workingDir: string;
	buildCommandDir: string;
	projectDir: string;
	packageManager: PackageManagerConfig;
	customBuildCommand?: string;
	environmentVariables?: Record<string, string>;
	deploymentId?: string;
}

export async function setupSimpleWorkerProject(
	options: BuildSimpleWorkerOptions,
	entrypoint: string,
): Promise<void> {
	const { workingDir, projectDir, packageManager, deploymentId } = options;

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			`Detected simple worker with entrypoint: ${entrypoint}`,
		);
	}

	// Create wrangler.json for simple worker
	const wranglerConfig = `{
	"$schema": "node_modules/wrangler/config-schema.json",
	"name": "worker",
	"main": "${entrypoint}",
	"compatibility_flags": ["nodejs_compat"],
	"compatibility_date": "2025-04-02"
}
`;

	await writeFile(join(workingDir, "wrangler.json"), wranglerConfig, "utf-8");

	logger.info("Created wrangler.json for simple worker", {
		entrypoint,
	});

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			"Created wrangler.json for simple worker",
		);
	}

	// Add wrangler as a dev dependency
	let isPnpmWorkspace = false;
	if (packageManager.name === "pnpm") {
		try {
			await access(join(projectDir, "pnpm-workspace.yaml"));
			isPnpmWorkspace = true;
			logger.debug("Detected pnpm workspace");
		} catch {
			// Not a pnpm workspace
		}
	}

	const addCommand =
		packageManager.name === "npm"
			? "npm install --save-dev wrangler@4.53.0"
			: packageManager.name === "yarn"
				? "yarn add -D wrangler@4.53.0"
				: isPnpmWorkspace
					? "pnpm add -w -D wrangler@4.53.0"
					: "pnpm add -D wrangler@4.53.0";

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			"Adding wrangler...",
		);
	}

	logger.info("Adding wrangler", {
		packageManager: packageManager.name,
		isPnpmWorkspace,
	});

	const addStartTime = Date.now();
	const addResult = await execStream(addCommand, {
		cwd: projectDir,
		deploymentId,
		command: addCommand,
	});

	if (addResult.exitCode !== 0) {
		throw new Error(`Failed to add wrangler: ${addResult.stderr}`);
	}

	const addDuration = Date.now() - addStartTime;
	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			`wrangler added in ${addDuration}ms`,
			addCommand,
		);
	}
}

export async function buildSimpleWorker(
	options: BuildSimpleWorkerOptions,
): Promise<string> {
	const {
		workingDir,
		buildCommandDir,
		packageManager,
		customBuildCommand,
		environmentVariables,
		deploymentId,
	} = options;

	// Run custom build command if provided
	if (customBuildCommand) {
		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				DeploymentLogLevel.INFO,
				`Running custom build command: ${customBuildCommand}...`,
			);
		}

		logger.info("Running custom build command for simple worker", {
			packageManager: packageManager.name,
			buildCommand: customBuildCommand,
			buildCommandDir,
		});

		const customBuildStartTime = Date.now();
		const customBuildResult = await execStream(customBuildCommand, {
			cwd: buildCommandDir,
			env: {
				...(environmentVariables || {}),
				NODE_ENV: "production",
			},
			deploymentId,
			command: customBuildCommand,
		});

		if (customBuildResult.exitCode !== 0) {
			throw new Error(`Custom build failed: ${customBuildResult.stderr}`);
		}

		const customBuildDuration = Date.now() - customBuildStartTime;
		logger.info("Custom build completed");

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				DeploymentLogLevel.INFO,
				`Custom build completed in ${customBuildDuration}ms`,
				customBuildCommand,
			);
		}
	}

	// Run wrangler build to bundle the worker
	const wranglerBuildCommand =
		packageManager.name === "npm"
			? "npx wrangler build"
			: packageManager.name === "yarn"
				? "yarn wrangler build"
				: "pnpm wrangler build";

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			"Running wrangler build to bundle worker...",
		);
	}

	logger.info("Running wrangler build for simple worker", {
		packageManager: packageManager.name,
	});

	const wranglerBuildStartTime = Date.now();
	const wranglerBuildResult = await execStream(wranglerBuildCommand, {
		cwd: workingDir,
		env: {
			...(environmentVariables || {}),
			NODE_ENV: "production",
		},
		deploymentId,
		command: wranglerBuildCommand,
	});

	if (wranglerBuildResult.exitCode !== 0) {
		throw new Error(`Wrangler build failed: ${wranglerBuildResult.stderr}`);
	}

	const wranglerBuildDuration = Date.now() - wranglerBuildStartTime;
	logger.info("Wrangler build completed");

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			`Wrangler build completed in ${wranglerBuildDuration}ms`,
			wranglerBuildCommand,
		);
	}

	const outputDir = join(workingDir, "dist");

	// Log dist directory size
	const distDuCommand = "du -sh dist";
	const distDuResult = await execStream(distDuCommand, {
		cwd: workingDir,
		deploymentId,
		command: distDuCommand,
	});

	if (distDuResult.exitCode === 0) {
		const distSizeOutput = distDuResult.stdout.trim();
		logger.info("dist directory size", { size: distSizeOutput });

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				DeploymentLogLevel.INFO,
				`dist directory size: ${distSizeOutput}`,
				distDuCommand,
			);
		}
	}

	try {
		await access(outputDir);
		const distContents = await readdir(outputDir);
		logger.info("dist directory contents", {
			outputDir,
			contents: distContents,
			count: distContents.length,
		});

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				DeploymentLogLevel.INFO,
				`dist directory contains ${distContents.length} items: ${distContents.join(", ")}`,
			);
		}
	} catch (error) {
		logger.error(
			"dist directory not found or not accessible",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw new Error(
			`dist output directory not found at ${outputDir}: ${error}`,
		);
	}

	return outputDir;
}
