import { access, copyFile, readdir, writeFile } from "fs/promises";
import { join } from "path";

import { addLogEntry } from "@/utils/add-log-entry.js";
import { execStream } from "@/utils/exec-stream.js";

import { DeploymentLogLevel } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { modifyNextConfigForStandalone } from "./project-detector.js";

import type { PackageManagerConfig } from "@/utils/lockfile-detector.js";

export interface BuildNextJsOptions {
	workingDir: string;
	buildCommandDir: string;
	projectDir: string;
	packageManager: PackageManagerConfig;
	customBuildCommand?: string;
	environmentVariables?: Record<string, string>;
	deploymentId?: string;
}

export async function setupNextJsProject(
	options: BuildNextJsOptions,
): Promise<void> {
	const { workingDir, projectDir, packageManager, deploymentId } = options;

	const openNextConfig = `import { defineCloudflareConfig } from "@opennextjs/cloudflare";

export default defineCloudflareConfig({});
`;

	await writeFile(
		join(workingDir, "open-next.config.ts"),
		openNextConfig,
		"utf-8",
	);

	logger.info("Created open-next.config.ts");

	const wranglerConfig = `{
	"$schema": "node_modules/wrangler/config-schema.json",
	"name": "next-app",
	"main": ".open-next/worker.js",
	"compatibility_flags": ["nodejs_compat"],
	"compatibility_date": "2025-04-02",
	"assets": {
		"binding": "ASSETS",
		"directory": ".open-next/assets"
	}
}
`;

	await writeFile(join(workingDir, "wrangler.json"), wranglerConfig, "utf-8");

	logger.info("Created wrangler.json");

	// Determine the command to add @opennextjs/cloudflare based on package manager
	// Check if pnpm-workspace.yaml exists to determine if we need the -w flag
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
			? "npm install --save-dev @opennextjs/cloudflare@1.14.8 wrangler@4.53.0"
			: packageManager.name === "yarn"
				? "yarn add -D @opennextjs/cloudflare@1.14.8 wrangler@4.53.0"
				: isPnpmWorkspace
					? "pnpm add -w -D @opennextjs/cloudflare@1.14.8 wrangler@4.53.0"
					: "pnpm add -D @opennextjs/cloudflare@1.14.8 wrangler@4.53.0";

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			"Adding @opennextjs/cloudflare...",
		);
	}

	logger.info("Adding @opennextjs/cloudflare", {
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
		throw new Error(
			`Failed to add @opennextjs/cloudflare: ${addResult.stderr}`,
		);
	}

	const addDuration = Date.now() - addStartTime;
	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			`@opennextjs/cloudflare added in ${addDuration}ms`,
			addCommand,
		);
	}
}

export async function buildNextJsProject(
	options: BuildNextJsOptions,
	nextConfigFile: string,
): Promise<string> {
	const {
		workingDir,
		buildCommandDir,
		packageManager,
		customBuildCommand,
		environmentVariables,
		deploymentId,
	} = options;

	// Modify next.config to set output: 'standalone'
	await modifyNextConfigForStandalone(workingDir, nextConfigFile, deploymentId);

	// Only run custom build command separately if provided
	// Otherwise, let opennextjs-cloudflare handle the entire Next.js build
	// to avoid path computation issues in monorepos
	if (customBuildCommand) {
		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				DeploymentLogLevel.INFO,
				`Running custom build command: ${customBuildCommand}...`,
			);
		}

		logger.info("Running custom build command", {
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

		// Log .next directory size
		const duCommand = "du -sh .next";
		const duResult = await execStream(duCommand, {
			cwd: workingDir,
			deploymentId,
			command: duCommand,
		});

		if (duResult.exitCode === 0) {
			const sizeOutput = duResult.stdout.trim();
			logger.info(".next directory size", { size: sizeOutput });

			if (deploymentId) {
				await addLogEntry(
					deploymentId,
					DeploymentLogLevel.INFO,
					`.next directory size: ${sizeOutput}`,
					duCommand,
				);
			}
		}
	}

	// Determine the command to run opennextjs-cloudflare build
	// Only skip Next.js build if we already ran a custom build command
	const skipNextBuild = customBuildCommand ? " --skipNextBuild" : "";
	const buildCommand =
		packageManager.name === "npm"
			? `npx opennextjs-cloudflare build${skipNextBuild}`
			: packageManager.name === "yarn"
				? `yarn opennextjs-cloudflare build${skipNextBuild}`
				: `pnpm opennextjs-cloudflare build${skipNextBuild}`;

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			"Running opennextjs-cloudflare build...",
		);
	}

	logger.info("Running opennextjs-cloudflare build", {
		packageManager: packageManager.name,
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

	// Copy WASM files from .open-next to dist
	// Wrangler doesn't automatically copy WASM files when bundling
	const openNextDir = join(workingDir, ".open-next");
	try {
		const copyWasmFiles = async (sourceDir: string, targetDir: string) => {
			const entries = await readdir(sourceDir, { withFileTypes: true });
			for (const entry of entries) {
				const sourcePath = join(sourceDir, entry.name);
				if (entry.isDirectory()) {
					await copyWasmFiles(sourcePath, targetDir);
				} else if (entry.isFile() && entry.name.endsWith(".wasm")) {
					const targetPath = join(targetDir, entry.name);
					await copyFile(sourcePath, targetPath);
					logger.info("Copied WASM file", {
						from: sourcePath,
						to: targetPath,
					});
					if (deploymentId) {
						await addLogEntry(
							deploymentId,
							DeploymentLogLevel.INFO,
							`Copied WASM file: ${entry.name}`,
						);
					}
				}
			}
		};

		await copyWasmFiles(openNextDir, outputDir);
	} catch (error) {
		logger.warn("Failed to copy WASM files", {
			error: error instanceof Error ? error.message : String(error),
		});
	}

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
			logger.warn("dist/assets directory not found");
			if (deploymentId) {
				await addLogEntry(
					deploymentId,
					DeploymentLogLevel.WARNING,
					"dist/assets directory not found - assets may not be available",
				);
			}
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
