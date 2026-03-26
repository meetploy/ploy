import { access, readdir, writeFile } from "fs/promises";
import { join } from "path";

import { addLogEntry } from "@/utils/add-log-entry.js";
import { execStream } from "@/utils/exec-stream.js";

import { BuildLogLevel } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	getAddDevDependencyCommand,
	getRunCommand,
	isPnpmWorkspace,
	type PackageManagerName,
} from "@meetploy/tools";

import {
	getCompatibilityFlags,
	getCompatibilityDate,
	DEFAULT_COMPATIBILITY_FLAGS,
	DEFAULT_COMPATIBILITY_DATE,
	type PloyConfig,
} from "./ploy-config.js";

import type { PackageManagerConfig } from "@/utils/lockfile-detector.js";

export interface BuildSimpleWorkerOptions {
	workingDir: string;
	buildCommandDir: string;
	projectDir: string;
	packageManager: PackageManagerConfig;
	customBuildCommand?: string;
	environmentVariables?: Record<string, string>;
	deploymentId?: string;
	ployConfig?: PloyConfig | null;
}

export async function setupSimpleWorkerProject(
	options: BuildSimpleWorkerOptions,
	entrypoint: string,
): Promise<void> {
	const { workingDir, projectDir, packageManager, deploymentId, ployConfig } =
		options;

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`Detected simple worker with entrypoint: ${entrypoint}`,
		);
	}

	// Get compatibility flags and date from config or use defaults
	const compatibilityFlags = ployConfig
		? getCompatibilityFlags(ployConfig)
		: DEFAULT_COMPATIBILITY_FLAGS;
	const compatibilityDate = ployConfig
		? getCompatibilityDate(ployConfig)
		: DEFAULT_COMPATIBILITY_DATE;

	// Create wrangler.json for simple worker
	const wranglerConfig = `{
	"$schema": "node_modules/wrangler/config-schema.json",
	"name": "worker",
	"main": "${entrypoint}",
	"compatibility_flags": ${JSON.stringify(compatibilityFlags)},
	"compatibility_date": "${compatibilityDate}"
}
`;

	await writeFile(join(workingDir, "wrangler.json"), wranglerConfig, "utf-8");

	logger.info("Created wrangler.json for simple worker", {
		entrypoint,
	});

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			"Created wrangler.json for simple worker",
		);
	}

	// Check if wrangler is already installed
	const wranglerPath = join(projectDir, "node_modules", "wrangler");
	let wranglerInstalled = false;
	try {
		await access(wranglerPath);
		wranglerInstalled = true;
		logger.info("wrangler already installed, skipping add");
		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				"wrangler already installed, skipping add",
			);
		}
	} catch {
		// wrangler not installed, need to add it
	}

	if (!wranglerInstalled) {
		const isWorkspace =
			packageManager.name === "pnpm" && (await isPnpmWorkspace(projectDir));
		if (isWorkspace) {
			logger.debug("Detected pnpm workspace");
		}

		const addCommand = getAddDevDependencyCommand(
			packageManager.name as PackageManagerName,
			["wrangler@4.77.0"],
			isWorkspace,
		);

		if (deploymentId) {
			await addLogEntry(deploymentId, BuildLogLevel.INFO, "Adding wrangler...");
		}

		logger.info("Adding wrangler", {
			packageManager: packageManager.name,
			isWorkspace,
		});

		const addStartTime = Date.now();
		const addResult = await execStream(addCommand, {
			cwd: projectDir,
			deploymentId,
			command: addCommand,
		});

		if (addResult.exitCode !== 0) {
			throw new Error(`Failed to add wrangler: ${String(addResult.stderr)}`);
		}

		const addDuration = Date.now() - addStartTime;
		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				`wrangler added in ${String(addDuration)}ms`,
				addCommand,
			);
		}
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
				BuildLogLevel.INFO,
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
				...(environmentVariables ?? {}),
				NODE_ENV: "production",
			},
			deploymentId,
			command: customBuildCommand,
		});

		if (customBuildResult.exitCode !== 0) {
			throw new Error(
				`Custom build failed: ${String(customBuildResult.stderr)}`,
			);
		}

		const customBuildDuration = Date.now() - customBuildStartTime;
		logger.info("Custom build completed");

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				`Custom build completed in ${String(customBuildDuration)}ms`,
				customBuildCommand,
			);
		}
	}

	const wranglerBuildCommand = getRunCommand(
		packageManager.name as PackageManagerName,
		"wrangler build",
	);

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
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
			...(environmentVariables ?? {}),
			NODE_ENV: "production",
		},
		deploymentId,
		command: wranglerBuildCommand,
	});

	if (wranglerBuildResult.exitCode !== 0) {
		throw new Error(
			`Wrangler build failed: ${String(wranglerBuildResult.stderr)}`,
		);
	}

	const wranglerBuildDuration = Date.now() - wranglerBuildStartTime;
	logger.info("Wrangler build completed");

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`Wrangler build completed in ${String(wranglerBuildDuration)}ms`,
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
		const distSizeOutput = String(distDuResult.stdout).trim();
		logger.info("dist directory size", { size: distSizeOutput });

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				`dist directory size: ${String(distSizeOutput)}`,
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
				BuildLogLevel.INFO,
				`dist directory contains ${String(distContents.length)} items: ${distContents.join(", ")}`,
			);
		}
	} catch (error) {
		logger.error(
			"dist directory not found or not accessible",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw new Error(
			`dist output directory not found at ${outputDir}: ${String(error)}`,
		);
	}

	return outputDir;
}
