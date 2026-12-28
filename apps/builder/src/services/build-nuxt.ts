import { access, readdir, writeFile } from "fs/promises";
import { join } from "path";

import { addLogEntry } from "@/utils/add-log-entry.js";
import { execStream } from "@/utils/exec-stream.js";

import { logger } from "@meetploy/logger";
import { BuildLogLevel } from "@meetploy/shared/build-enums";
import {
	getAddDevDependencyCommand,
	getRunCommand,
	isPnpmWorkspace,
	type PackageManagerName,
} from "@meetploy/tools/build";

import { writeFrameworkAssetManifest } from "./framework-assets.js";
import {
	getCompatibilityFlags,
	getCompatibilityDate,
	DEFAULT_COMPATIBILITY_FLAGS,
	DEFAULT_COMPATIBILITY_DATE,
	type PloyConfig,
} from "./ploy-config.js";

import type { FrameworkAssetConfig } from "./framework-assets.js";
import type { PackageManagerConfig } from "@/utils/lockfile-detector.js";

export interface BuildNuxtOptions {
	workingDir: string;
	buildCommandDir: string;
	projectDir: string;
	packageManager: PackageManagerConfig;
	customBuildCommand?: string;
	environmentVariables?: Record<string, string>;
	deploymentId?: string;
	ployConfig?: PloyConfig | null;
}

export async function setupNuxtProject(
	options: BuildNuxtOptions,
	nuxtConfigFile: string,
): Promise<void> {
	const { workingDir, projectDir, packageManager, deploymentId, ployConfig } =
		options;

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`Detected Nuxt project: ${nuxtConfigFile}`,
		);
	}

	// Get compatibility flags and date from config or use defaults
	const compatibilityFlags = ployConfig
		? getCompatibilityFlags(ployConfig)
		: DEFAULT_COMPATIBILITY_FLAGS;
	const compatibilityDate = ployConfig
		? getCompatibilityDate(ployConfig)
		: DEFAULT_COMPATIBILITY_DATE;

	// Create wrangler.json for Nuxt (Nitro outputs to .output/server/)
	const wranglerConfig = `{
	"$schema": "node_modules/wrangler/config-schema.json",
	"name": "nuxt-app",
	"main": ".output/server/index.mjs",
	"compatibility_flags": ${JSON.stringify(compatibilityFlags)},
	"compatibility_date": "${compatibilityDate}",
	"assets": {
		"binding": "ASSETS",
		"directory": ".output/public",
		"run_worker_first": ${JSON.stringify(ployConfig?.assets?.run_worker_first ?? true)}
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
			BuildLogLevel.INFO,
			"Created wrangler.json for Nuxt",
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

export async function buildNuxtProject(options: BuildNuxtOptions): Promise<{
	outputDir: string;
	assetsDir: string;
	assetConfig: FrameworkAssetConfig;
}> {
	const {
		workingDir,
		buildCommandDir,
		packageManager,
		customBuildCommand,
		environmentVariables,
		deploymentId,
	} = options;

	// Run nuxt build (or custom build command if provided)
	const nuxtBuildCommand =
		customBuildCommand ??
		getRunCommand(packageManager.name as PackageManagerName, "nuxt build");

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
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
			...(environmentVariables ?? {}),
			NODE_ENV: "production",
			NITRO_PRESET: "cloudflare_module",
			// Nitro's legacy preset imports a KV manifest instead of using ASSETS.
			COMPATIBILITY_DATE:
				environmentVariables?.COMPATIBILITY_DATE ??
				(options.ployConfig
					? getCompatibilityDate(options.ployConfig)
					: DEFAULT_COMPATIBILITY_DATE),
		},
		deploymentId,
		command: nuxtBuildCommand,
	});

	if (nuxtBuildResult.exitCode !== 0) {
		throw new Error(
			`${customBuildCommand ? "Custom build" : "Nuxt build"} failed: ${String(nuxtBuildResult.stderr)}`,
		);
	}

	const nuxtBuildDuration = Date.now() - nuxtBuildStartTime;
	logger.info(
		customBuildCommand ? "Custom build completed" : "Nuxt build completed",
	);

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`${customBuildCommand ? "Custom build" : "Nuxt build"} completed in ${String(nuxtBuildDuration)}ms`,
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
		const sizeOutput = String(duResult.stdout).trim();
		logger.info(".output directory size", { size: sizeOutput });

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				`.output directory size: ${String(sizeOutput)}`,
				duCommand,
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

	logger.info("Running wrangler build", {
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
					BuildLogLevel.INFO,
					`dist/assets directory contains ${String(assetsContents.length)} items`,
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
			`dist output directory not found at ${outputDir}: ${String(error)}`,
		);
	}

	const assetConfig = await writeFrameworkAssetManifest(
		outputDir,
		"index.js",
		options.ployConfig,
	);
	return {
		outputDir,
		assetsDir: join(workingDir, ".output", "public"),
		assetConfig,
	};
}
