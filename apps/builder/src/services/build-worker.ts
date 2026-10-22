import { access, readdir, writeFile } from "fs/promises";
import { basename, join } from "path";

import { addLogEntry } from "@/utils/add-log-entry.js";
import { execStream } from "@/utils/exec-stream.js";
import {
	resolveWranglerBuild,
	resolveWranglerFromPloyCli,
} from "@/utils/wrangler-resolver.js";

import { logger } from "@meetploy/logger";
import { BuildLogLevel } from "@meetploy/shared/build-enums";
import {
	getAddDevDependencyCommand,
	isPnpmWorkspace,
	type PackageManagerName,
} from "@meetploy/tools/build";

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

	// Prefer the wrangler bundled with @meetploy/cli when the project already
	// depends on it, so we don't install wrangler into the project on every
	// build.
	const cliWrangler = resolveWranglerFromPloyCli(projectDir);
	let wranglerAvailable = cliWrangler !== null;
	if (wranglerAvailable) {
		logger.info("Using wrangler from @meetploy/cli, skipping add", {
			wrangler: cliWrangler,
		});
		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				"Using wrangler bundled with @meetploy/cli, skipping add",
			);
		}
	} else {
		// Otherwise check if wrangler is already installed in the project.
		const wranglerPath = join(projectDir, "node_modules", "wrangler");
		try {
			await access(wranglerPath);
			wranglerAvailable = true;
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
	}

	if (!wranglerAvailable) {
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

export interface SimpleWorkerBuildResult {
	outputDir: string;
	assetsDir?: string;
	assetConfig?: {
		binding?: string;
		notFoundHandling?: "none" | "404-page" | "single-page-application";
		runWorkerFirst?: boolean | string[];
	};
}

/**
 * Maps a worker entrypoint to the bundle name wrangler emits into --outdir
 * (src/index.ts -> index.js, workers/app.ts -> app.js).
 */
export function getEntryBundleName(entrypoint: string): string {
	return basename(entrypoint).replace(/\.[^.]+$/, "") + ".js";
}

export async function buildSimpleWorker(
	options: BuildSimpleWorkerOptions,
	entrypoint: string,
): Promise<SimpleWorkerBuildResult> {
	const {
		workingDir,
		buildCommandDir,
		projectDir,
		packageManager,
		customBuildCommand,
		environmentVariables,
		deploymentId,
		ployConfig,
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

	const wranglerBuild = resolveWranglerBuild(
		projectDir,
		packageManager.name as PackageManagerName,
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
		fromCli: wranglerBuild.fromCli,
	});

	const wranglerBuildStartTime = Date.now();
	const wranglerBuildResult = await execStream(wranglerBuild.exec, {
		cwd: workingDir,
		env: {
			...(environmentVariables ?? {}),
			NODE_ENV: "production",
		},
		deploymentId,
		command: wranglerBuild.display,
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
			wranglerBuild.display,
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

	let distContents: string[];
	try {
		await access(outputDir);
		distContents = await readdir(outputDir);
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

	// wrangler names the emitted bundle after the entry file, so a non-index
	// entrypoint (e.g. ploy.yaml `main: workers/app.ts` -> app.js) needs a
	// manifest for the runtime loader, which otherwise only tries worker.js
	// and index.js.
	const entryBundleName = getEntryBundleName(entrypoint);
	let mainModule: string | null = null;
	for (const candidate of [entryBundleName, "index.js", "worker.js"]) {
		if (distContents.includes(candidate)) {
			mainModule = candidate;
			break;
		}
	}
	if (!mainModule) {
		throw new Error(
			`Bundled worker not found in ${outputDir} (expected ${entryBundleName}, index.js, or worker.js; found: ${distContents.join(", ")})`,
		);
	}

	// Static assets for simple workers come from ploy.yaml `assets.directory`
	// (no framework emits an asset directory on this path). The directory is
	// produced by the custom build command, so resolve it after the build.
	let assetsDir: string | undefined;
	let assetConfig: SimpleWorkerBuildResult["assetConfig"];
	const assetsDirectory = ployConfig?.assets?.directory;
	if (assetsDirectory) {
		const resolvedAssetsDir = join(workingDir, assetsDirectory);
		try {
			await access(resolvedAssetsDir);
		} catch {
			throw new Error(
				`Assets directory '${assetsDirectory}' from ploy.yaml does not exist after the build (looked in ${resolvedAssetsDir})`,
			);
		}
		assetsDir = resolvedAssetsDir;
		assetConfig = {
			binding: ployConfig.assets?.binding,
			notFoundHandling: ployConfig.assets?.not_found_handling,
			runWorkerFirst: ployConfig.assets?.run_worker_first,
		};

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				`Uploading static assets from ${assetsDirectory}`,
			);
		}
	}

	const manifest = {
		version: 1,
		mainModule,
		assets: assetConfig,
	};

	await writeFile(
		join(outputDir, "ploy-manifest.json"),
		JSON.stringify(manifest, null, "\t"),
		"utf-8",
	);

	logger.info("Simple worker build finished", {
		outputDir,
		mainModule,
		assetsDir,
	});

	return { outputDir, assetsDir, assetConfig };
}
