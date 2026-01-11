import { access, readdir, writeFile } from "fs/promises";
import { join } from "path";

import { addLogEntry } from "@/utils/add-log-entry.js";
import { execStream } from "@/utils/exec-stream.js";

import { DeploymentLogLevel } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { PackageManagerConfig } from "@/utils/lockfile-detector.js";

export interface BuildNuxtOptions {
	workingDir: string;
	buildCommandDir: string;
	projectDir: string;
	packageManager: PackageManagerConfig;
	customBuildCommand?: string;
	environmentVariables?: Record<string, string>;
	deploymentId?: string;
}

export async function setupNuxtProject(
	options: BuildNuxtOptions,
	nuxtConfigFile: string,
): Promise<void> {
	const { workingDir, projectDir, packageManager, deploymentId } = options;

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			`Detected Nuxt project: ${nuxtConfigFile}`,
		);
	}

	// Create wrangler.json for Nuxt (Nitro outputs to .output/server/)
	const wranglerConfig = `{
	"$schema": "node_modules/wrangler/config-schema.json",
	"name": "nuxt-app",
	"main": ".output/server/index.mjs",
	"compatibility_flags": ["nodejs_compat"],
	"compatibility_date": "2025-04-02",
	"assets": {
		"binding": "ASSETS",
		"directory": ".output/public"
	}
}
`;

	await writeFile(join(workingDir, "wrangler.json"), wranglerConfig, "utf-8");

	logger.info("Created wrangler.json for Nuxt", {
		configFile: nuxtConfigFile,
	});

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			"Created wrangler.json for Nuxt",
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

export async function buildNuxtProject(
	options: BuildNuxtOptions,
): Promise<string> {
	const {
		workingDir,
		buildCommandDir,
		packageManager,
		customBuildCommand,
		environmentVariables,
		deploymentId,
	} = options;

	// Run nuxt build (or custom build command if provided)
	const nuxtBuildCommand = customBuildCommand
		? customBuildCommand
		: packageManager.name === "npm"
			? "npx nuxt build"
			: packageManager.name === "yarn"
				? "yarn nuxt build"
				: "pnpm nuxt build";

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			customBuildCommand
				? `Running custom build command: ${customBuildCommand}...`
				: "Running nuxt build...",
		);
	}

	logger.info(
		customBuildCommand ? "Running custom build command" : "Running nuxt build",
		{
			packageManager: packageManager.name,
			buildCommand: nuxtBuildCommand,
			buildCommandDir,
		},
	);

	const nuxtBuildStartTime = Date.now();
	const nuxtBuildResult = await execStream(nuxtBuildCommand, {
		cwd: buildCommandDir,
		env: {
			...(environmentVariables || {}),
			NODE_ENV: "production",
		},
		deploymentId,
		command: nuxtBuildCommand,
	});

	if (nuxtBuildResult.exitCode !== 0) {
		throw new Error(
			`${customBuildCommand ? "Custom build" : "Nuxt build"} failed: ${nuxtBuildResult.stderr}`,
		);
	}

	const nuxtBuildDuration = Date.now() - nuxtBuildStartTime;
	logger.info(
		customBuildCommand ? "Custom build completed" : "Nuxt build completed",
	);

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			`${customBuildCommand ? "Custom build" : "Nuxt build"} completed in ${nuxtBuildDuration}ms`,
			nuxtBuildCommand,
		);
	}

	// Log .output directory size
	const duCommand = "du -sh .output";
	const duResult = await execStream(duCommand, {
		cwd: workingDir,
		deploymentId,
		command: duCommand,
	});

	if (duResult.exitCode === 0) {
		const sizeOutput = duResult.stdout.trim();
		logger.info(".output directory size", { size: sizeOutput });

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				DeploymentLogLevel.INFO,
				`.output directory size: ${sizeOutput}`,
				duCommand,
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

	logger.info("Running wrangler build", {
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

		// Check assets directory
		const assetsDir = join(outputDir, "assets");
		try {
			await access(assetsDir);
			const assetsContents = await readdir(assetsDir);
			logger.info("dist/assets directory contents", {
				assetsDir,
				contents: assetsContents.slice(0, 20), // First 20 items
				count: assetsContents.length,
			});

			if (deploymentId) {
				await addLogEntry(
					deploymentId,
					DeploymentLogLevel.INFO,
					`dist/assets directory contains ${assetsContents.length} items`,
				);
			}
		} catch {
			// assets directory may not exist for all Nuxt builds
			logger.debug("dist/assets directory not found (may be normal for Nuxt)");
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
