import {
	access,
	copyFile,
	mkdir,
	readdir,
	readFile,
	rm,
	writeFile,
} from "fs/promises";
import { join } from "path";

import { addLogEntry } from "@/utils/add-log-entry.js";
import { execStream } from "@/utils/exec-stream.js";
import { detectPackageManager } from "@/utils/lockfile-detector.js";
import { logBuildToolVersions } from "@/utils/log-build-tool-versions.js";
import { setDefaultToolVersion } from "@/utils/set-default-tool-version.js";

import {
	db,
	DeploymentLogLevel,
	eq,
	getGitHubToken,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { readPloyConfigFromDirectory } from "./ploy-config.js";

import type { PloyConfig } from "./ploy-config.js";
import type { PackageManagerConfig } from "@/utils/lockfile-detector.js";

export interface BuildResult {
	outputDir: string;
	success: boolean;
	error?: string;
	ployConfig?: PloyConfig | null;
}

export interface BuildFromDirectoryOptions {
	/** The directory containing the project to build */
	projectDir: string;
	/** Whether this is a dynamic (worker) or static build */
	projectKind: "static" | "dynamic";
	/** Custom build command to run instead of the default */
	customBuildCommand?: string;
	/** Custom output directory for static builds (default: "out") */
	customOutDir?: string;
	/** Environment variables to pass to the build */
	environmentVariables?: Record<string, string>;
	/** Optional deployment ID for logging */
	deploymentId?: string;
	/** The directory to install dependencies in (for monorepos) */
	installDir?: string;
	/** The directory to run the build command in (for monorepos with buildCommandInInstallBase) */
	buildCommandDir?: string;
}

async function detectNextJsProject(projectDir: string): Promise<string | null> {
	const configFiles = ["next.config.ts", "next.config.mjs", "next.config.js"];

	for (const configFile of configFiles) {
		try {
			await access(join(projectDir, configFile));
			logger.info("Detected Next.js project", { configFile });
			return configFile;
		} catch {
			// File doesn't exist, continue checking
		}
	}

	logger.info("No Next.js configuration found");
	return null;
}

async function detectSimpleWorker(projectDir: string): Promise<string | null> {
	const entrypoints = ["index.ts", "src/index.ts"];

	for (const entrypoint of entrypoints) {
		try {
			await access(join(projectDir, entrypoint));
			logger.info("Detected simple worker project", { entrypoint });
			return entrypoint;
		} catch {
			// File doesn't exist, continue checking
		}
	}

	logger.info("No simple worker entrypoint found");
	return null;
}

async function detectNuxtProject(projectDir: string): Promise<string | null> {
	const configFiles = ["nuxt.config.ts", "nuxt.config.js"];

	for (const configFile of configFiles) {
		try {
			await access(join(projectDir, configFile));
			logger.info("Detected Nuxt project", { configFile });
			return configFile;
		} catch {
			// File doesn't exist, continue checking
		}
	}

	logger.info("No Nuxt configuration found");
	return null;
}

export async function modifyNextConfigForStandalone(
	projectDir: string,
	configFileName: string,
	deploymentId?: string,
): Promise<void> {
	const configPath = join(projectDir, configFileName);

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			"Modifying next.config to set output: 'standalone'...",
		);
	}

	logger.info("Modifying next.config for standalone output", {
		configFile: configFileName,
	});

	try {
		const originalConfig = await readFile(configPath, "utf-8");

		// Check if output is already set
		if (originalConfig.includes("output:")) {
			logger.info("Config already contains output setting, modifying...");

			// Replace any existing output setting with 'standalone'
			const modifiedConfig = originalConfig.replace(
				/output:\s*['"].*?['"]/g,
				"output: 'standalone'",
			);
			await writeFile(configPath, modifiedConfig, "utf-8");
		} else {
			// Add output: 'standalone' to the config
			logger.info("Adding output: 'standalone' to config");

			// Try to find opening brace and add the output property
			// This regex handles various patterns:
			// - const nextConfig: NextConfig = {
			// - const nextConfig = {
			// - export default {
			// - defineNextConfig({
			const modifiedConfig = originalConfig.replace(
				/((?:const\s+\w+(?:\s*:\s*[^=]+)?\s*=|export\s+default|defineNextConfig\()\s*\{)(\s*)/,
				(match, p1, p2) => {
					// If there's whitespace after {, preserve it and add output
					if (p2.includes("\n")) {
						return `${p1}\n  output: 'standalone',${p2}`;
					}
					// If it's an empty object or inline, add output with newline and closing brace spacing
					if (p2.trim() === "") {
						return `${p1}\n  output: 'standalone',\n`;
					}
					return `${p1}\n  output: 'standalone',${p2}`;
				},
			);

			await writeFile(configPath, modifiedConfig, "utf-8");
		}

		logger.info("Successfully modified next.config");

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				DeploymentLogLevel.INFO,
				"next.config modified successfully",
			);
		}
	} catch (error) {
		logger.error(
			"Failed to modify next.config",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw new Error(`Failed to modify next.config: ${error}`);
	}
}

async function cloneOrUpdateRepository(
	cloneUrl: string,
	token: string,
	destDir: string,
	branch: string,
	commitSha: string,
	deploymentId?: string,
): Promise<void> {
	// Validate commitSha format (40-character hex string)
	if (!/^[0-9a-f]{40}$/i.test(commitSha)) {
		throw new Error(`Invalid commit SHA format: ${commitSha}`);
	}

	const authenticatedUrl = cloneUrl.replace(
		"https://",
		`https://x-access-token:${token}@`,
	);

	// Check if directory already exists and is a valid git repository
	let dirExists = false;
	try {
		await access(destDir);
		// Verify it's actually a git repository by checking for .git directory
		const gitDirResult = await execStream(
			["git", "rev-parse", "--is-inside-work-tree"],
			{
				cwd: destDir,
			},
		);
		if (gitDirResult.exitCode === 0) {
			dirExists = true;
			logger.info("Repository directory already exists, fetching latest data", {
				destDir,
			});
		} else {
			// Directory exists but is not a valid git repository, remove it and re-clone
			logger.warn(
				"Directory exists but is not a valid git repository, removing and re-cloning",
				{ destDir },
			);
			await rm(destDir, { recursive: true, force: true });
		}
	} catch {
		// Directory doesn't exist, will clone
		logger.info("Repository directory does not exist, will clone", { destDir });
	}

	const startTime = Date.now();

	if (dirExists) {
		// Directory exists, fetch latest data
		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				DeploymentLogLevel.INFO,
				`Fetching latest data (commit: ${commitSha.substring(0, 7)})...`,
			);
		}

		// Update remote URL with fresh token to handle token expiration
		const setUrlResult = await execStream(
			["git", "remote", "set-url", "origin", authenticatedUrl],
			{
				cwd: destDir,
			},
		);

		if (setUrlResult.exitCode !== 0) {
			throw new Error(`Failed to update remote URL: ${setUrlResult.stderr}`);
		}

		const fetchResult = await execStream(["git", "fetch", "origin"], {
			cwd: destDir,
			deploymentId,
			command: "git fetch",
		});

		if (fetchResult.exitCode !== 0) {
			throw new Error(`Failed to fetch repository: ${fetchResult.stderr}`);
		}

		const duration = Date.now() - startTime;
		logger.info("Repository fetched successfully");

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				DeploymentLogLevel.INFO,
				`Repository fetched in ${duration}ms`,
				"git fetch",
			);
		}
	} else {
		// Directory doesn't exist, clone it
		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				DeploymentLogLevel.INFO,
				`Cloning repository (commit: ${commitSha.substring(0, 7)})...`,
			);
		}

		const cloneResult = await execStream(
			["git", "clone", "--branch", branch, authenticatedUrl, destDir],
			{
				deploymentId,
				command: "git clone",
			},
		);

		if (cloneResult.exitCode !== 0) {
			throw new Error(`Failed to clone repository: ${cloneResult.stderr}`);
		}

		const duration = Date.now() - startTime;
		logger.info("Repository cloned successfully");

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				DeploymentLogLevel.INFO,
				`Repository cloned in ${duration}ms`,
				"git clone",
			);
		}
	}

	// Discard local changes before checkout to avoid conflicts
	if (dirExists) {
		const resetBeforeCheckoutResult = await execStream(
			["git", "reset", "--hard", "HEAD"],
			{
				cwd: destDir,
			},
		);

		if (resetBeforeCheckoutResult.exitCode !== 0) {
			throw new Error(
				`Failed to reset local changes: ${resetBeforeCheckoutResult.stderr}`,
			);
		}

		const cleanBeforeCheckoutResult = await execStream(
			["git", "clean", "-fd"],
			{
				cwd: destDir,
			},
		);

		if (cleanBeforeCheckoutResult.exitCode !== 0) {
			throw new Error(
				`Failed to clean untracked files: ${cleanBeforeCheckoutResult.stderr}`,
			);
		}

		logger.info("Discarded local changes before checkout");
	}

	// Checkout the specific commit
	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			`Checking out commit ${commitSha.substring(0, 7)}...`,
		);
	}

	const checkoutResult = await execStream(["git", "checkout", commitSha], {
		cwd: destDir,
		deploymentId,
		command: "git checkout",
	});

	if (checkoutResult.exitCode !== 0) {
		throw new Error(`Failed to checkout commit: ${checkoutResult.stderr}`);
	}

	logger.info("Checked out commit successfully", { commitSha });

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			`Checked out commit ${commitSha.substring(0, 7)}`,
			"git checkout",
		);
	}

	const resetResult = await execStream(["git", "reset", "--hard", commitSha], {
		cwd: destDir,
		deploymentId,
		command: "git reset",
	});

	if (resetResult.exitCode !== 0) {
		throw new Error(`Failed to reset repository: ${resetResult.stderr}`);
	}

	logger.info("Reset repository to clean state", { commitSha });

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			"Reset repository to clean state",
			"git reset",
		);
	}

	const cleanResult = await execStream(["git", "clean", "-fd"], {
		cwd: destDir,
		deploymentId,
		command: "git clean",
	});

	if (cleanResult.exitCode !== 0) {
		throw new Error(`Failed to clean repository: ${cleanResult.stderr}`);
	}

	logger.info("Cleaned untracked files from repository");

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			"Cleaned untracked files from repository",
			"git clean",
		);
	}
}

/**
 * Builds a project from a directory on disk.
 * This is the pure build function without any GitHub/deployment dependencies.
 * Use this for e2e tests or when you already have the source code on disk.
 */
export async function buildFromDirectory(
	options: BuildFromDirectoryOptions,
): Promise<BuildResult> {
	const {
		projectDir,
		projectKind,
		customBuildCommand,
		customOutDir,
		environmentVariables,
		deploymentId,
		installDir: customInstallDir,
		buildCommandDir: customBuildCommandDir,
	} = options;

	const isDynamic = projectKind === "dynamic";

	// Default install and build directories to projectDir
	const installDir = customInstallDir || projectDir;
	const workingDir = projectDir;
	const buildCommandDir = customBuildCommandDir || workingDir;

	try {
		logger.info(`Starting ${isDynamic ? "dynamic" : "static"} build`, {
			projectDir,
			projectKind,
			workingDir,
			installDir,
		});

		// Ensure .tool-versions exists with pnpm version
		await setDefaultToolVersion(installDir);

		// Log build tool versions at the start of each build
		await logBuildToolVersions(deploymentId);

		// Detect package manager and get install command
		const packageManager = await detectPackageManager(installDir);

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				DeploymentLogLevel.INFO,
				`Installing dependencies with ${packageManager.name}...`,
			);
		}

		logger.info("Installing dependencies", {
			packageManager: packageManager.name,
			installDir,
		});

		const installStartTime = Date.now();
		const installResult = await execStream(packageManager.installCommand, {
			cwd: installDir,
			deploymentId,
			command: packageManager.installCommand,
		});

		if (installResult.exitCode !== 0) {
			throw new Error(
				`Failed to install dependencies: ${installResult.stderr}`,
			);
		}

		const installDuration = Date.now() - installStartTime;
		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				DeploymentLogLevel.INFO,
				`Dependencies installed in ${installDuration}ms`,
				packageManager.installCommand,
			);
		}

		// Run the actual build
		const buildResult = await runBuild({
			workingDir,
			buildCommandDir,
			projectDir,
			isDynamic,
			packageManager,
			customBuildCommand,
			customOutDir,
			environmentVariables,
			deploymentId,
		});

		return buildResult;
	} catch (error) {
		logger.error(
			"Build failed",
			error instanceof Error ? error : new Error(String(error)),
		);

		return {
			outputDir: "",
			success: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

interface RunBuildOptions {
	workingDir: string;
	buildCommandDir: string;
	projectDir: string;
	isDynamic: boolean;
	packageManager: PackageManagerConfig;
	customBuildCommand?: string;
	customOutDir?: string;
	environmentVariables?: Record<string, string>;
	deploymentId?: string;
}

/**
 * Runs the build process for a project.
 * This is the core build logic extracted from buildProject.
 */
async function runBuild(options: RunBuildOptions): Promise<BuildResult> {
	const {
		workingDir,
		buildCommandDir,
		projectDir,
		isDynamic,
		packageManager,
		customBuildCommand,
		customOutDir,
		environmentVariables,
		deploymentId,
	} = options;

	// Track which project type we detected for the build phase
	let isNextJsProject = false;
	let isNuxtProject = false;
	let isSimpleWorker = false;
	let simpleWorkerEntrypoint: string | null = null;

	if (isDynamic) {
		const nextConfigFile = await detectNextJsProject(workingDir);

		if (nextConfigFile) {
			isNextJsProject = true;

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

			await writeFile(
				join(workingDir, "wrangler.json"),
				wranglerConfig,
				"utf-8",
			);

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
					? "npm install --save-dev @opennextjs/cloudflare@1.14.7 wrangler@4.45.1"
					: packageManager.name === "yarn"
						? "yarn add -D @opennextjs/cloudflare@1.14.7 wrangler@4.45.1"
						: isPnpmWorkspace
							? "pnpm add -w -D @opennextjs/cloudflare@1.14.7 wrangler@4.45.1"
							: "pnpm add -D @opennextjs/cloudflare@1.14.7 wrangler@4.45.1";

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

			// Modify next.config to set output: 'standalone'
			await modifyNextConfigForStandalone(
				workingDir,
				nextConfigFile,
				deploymentId,
			);
		} else {
			// Not a Next.js project, check for Nuxt
			const nuxtConfigFile = await detectNuxtProject(workingDir);

			if (nuxtConfigFile) {
				isNuxtProject = true;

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

				await writeFile(
					join(workingDir, "wrangler.json"),
					wranglerConfig,
					"utf-8",
				);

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
						? "npm install --save-dev wrangler@4.45.1"
						: packageManager.name === "yarn"
							? "yarn add -D wrangler@4.45.1"
							: isPnpmWorkspace
								? "pnpm add -w -D wrangler@4.45.1"
								: "pnpm add -D wrangler@4.45.1";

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
			} else {
				// Not a Nuxt project, check for simple worker
				simpleWorkerEntrypoint = await detectSimpleWorker(workingDir);

				if (simpleWorkerEntrypoint) {
					isSimpleWorker = true;

					if (deploymentId) {
						await addLogEntry(
							deploymentId,
							DeploymentLogLevel.INFO,
							`Detected simple worker with entrypoint: ${simpleWorkerEntrypoint}`,
						);
					}

					// Create wrangler.json for simple worker
					const wranglerConfig = `{
	"$schema": "node_modules/wrangler/config-schema.json",
	"name": "worker",
	"main": "${simpleWorkerEntrypoint}",
	"compatibility_flags": ["nodejs_compat"],
	"compatibility_date": "2025-04-02"
}
`;

					await writeFile(
						join(workingDir, "wrangler.json"),
						wranglerConfig,
						"utf-8",
					);

					logger.info("Created wrangler.json for simple worker", {
						entrypoint: simpleWorkerEntrypoint,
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
							? "npm install --save-dev wrangler@4.45.1"
							: packageManager.name === "yarn"
								? "yarn add -D wrangler@4.45.1"
								: isPnpmWorkspace
									? "pnpm add -w -D wrangler@4.45.1"
									: "pnpm add -D wrangler@4.45.1";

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
				} else {
					throw new Error(
						"Repository is not a Next.js, Nuxt, or simple worker project (no next.config.*, nuxt.config.*, index.ts, or src/index.ts found)",
					);
				}
			}
		}
	}

	let outputDir: string;

	if (isDynamic && isNextJsProject) {
		outputDir = await buildNextJsProject({
			workingDir,
			buildCommandDir,
			packageManager,
			customBuildCommand,
			environmentVariables,
			deploymentId,
		});
	} else if (isDynamic && isNuxtProject) {
		outputDir = await buildNuxtProject({
			workingDir,
			buildCommandDir,
			packageManager,
			customBuildCommand,
			environmentVariables,
			deploymentId,
		});
	} else if (isDynamic && isSimpleWorker) {
		outputDir = await buildSimpleWorker({
			workingDir,
			buildCommandDir,
			packageManager,
			customBuildCommand,
			environmentVariables,
			deploymentId,
		});
	} else {
		outputDir = await buildStaticProject({
			workingDir,
			packageManager,
			customBuildCommand,
			customOutDir,
			environmentVariables,
			deploymentId,
		});
	}

	const workingDirContents = await readdir(workingDir);
	logger.info("Working directory contents after build", {
		workingDir,
		contents: workingDirContents,
		count: workingDirContents.length,
	});

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			`Working directory contains ${workingDirContents.length} items: ${workingDirContents.join(", ")}`,
		);
	}

	logger.info(
		`${isDynamic ? "Dynamic" : "Static"} build completed successfully`,
		{
			outputDir,
		},
	);

	return {
		outputDir,
		success: true,
	};
}

interface BuildNextJsOptions {
	workingDir: string;
	buildCommandDir: string;
	packageManager: PackageManagerConfig;
	customBuildCommand?: string;
	environmentVariables?: Record<string, string>;
	deploymentId?: string;
}

async function buildNextJsProject(
	options: BuildNextJsOptions,
): Promise<string> {
	const {
		workingDir,
		buildCommandDir,
		packageManager,
		customBuildCommand,
		environmentVariables,
		deploymentId,
	} = options;

	// Run next build first (or custom build command if provided)
	const nextBuildCommand = customBuildCommand
		? customBuildCommand
		: packageManager.name === "npm"
			? "npx next build"
			: packageManager.name === "yarn"
				? "yarn next build"
				: "pnpm next build";

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			customBuildCommand
				? `Running custom build command: ${customBuildCommand}...`
				: "Running next build...",
		);
	}

	logger.info(
		customBuildCommand ? "Running custom build command" : "Running next build",
		{
			packageManager: packageManager.name,
			buildCommand: nextBuildCommand,
			buildCommandDir,
		},
	);

	const nextBuildStartTime = Date.now();
	const nextBuildResult = await execStream(nextBuildCommand, {
		cwd: buildCommandDir,
		env: {
			...(environmentVariables || {}),
			NODE_ENV: "production",
		},
		deploymentId,
		command: nextBuildCommand,
	});

	if (nextBuildResult.exitCode !== 0) {
		throw new Error(
			`${customBuildCommand ? "Custom build" : "Next build"} failed: ${nextBuildResult.stderr}`,
		);
	}

	const nextBuildDuration = Date.now() - nextBuildStartTime;
	logger.info(
		customBuildCommand ? "Custom build completed" : "Next build completed",
	);

	if (deploymentId) {
		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			`${customBuildCommand ? "Custom build" : "Next build"} completed in ${nextBuildDuration}ms`,
			nextBuildCommand,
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

	// Determine the command to run opennextjs-cloudflare build
	const buildCommand =
		packageManager.name === "npm"
			? "npx opennextjs-cloudflare build --skipNextBuild"
			: packageManager.name === "yarn"
				? "yarn opennextjs-cloudflare build --skipNextBuild"
				: "pnpm opennextjs-cloudflare build --skipNextBuild";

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

interface BuildNuxtOptions {
	workingDir: string;
	buildCommandDir: string;
	packageManager: PackageManagerConfig;
	customBuildCommand?: string;
	environmentVariables?: Record<string, string>;
	deploymentId?: string;
}

async function buildNuxtProject(options: BuildNuxtOptions): Promise<string> {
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

interface BuildSimpleWorkerOptions {
	workingDir: string;
	buildCommandDir: string;
	packageManager: PackageManagerConfig;
	customBuildCommand?: string;
	environmentVariables?: Record<string, string>;
	deploymentId?: string;
}

async function buildSimpleWorker(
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

	// Copy migrations folder if it exists (for drizzle migrations support)
	const migrationsDir = join(workingDir, "migrations");
	try {
		await access(migrationsDir);
		const destMigrationsDir = join(outputDir, "migrations");
		await mkdir(destMigrationsDir, { recursive: true });

		// Recursively copy migrations directory
		const copyDir = async (src: string, dest: string) => {
			const entries = await readdir(src, { withFileTypes: true });
			for (const entry of entries) {
				const srcPath = join(src, entry.name);
				const destPath = join(dest, entry.name);
				if (entry.isDirectory()) {
					await mkdir(destPath, { recursive: true });
					await copyDir(srcPath, destPath);
				} else if (entry.isFile()) {
					await copyFile(srcPath, destPath);
				}
			}
		};

		await copyDir(migrationsDir, destMigrationsDir);
		logger.info("Copied migrations folder to dist", { migrationsDir });

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				DeploymentLogLevel.INFO,
				"Copied migrations folder to dist for drizzle migrations support",
			);
		}
	} catch {
		// migrations directory doesn't exist, skip
		logger.debug("No migrations directory found, skipping");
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

interface BuildStaticOptions {
	workingDir: string;
	packageManager: PackageManagerConfig;
	customBuildCommand?: string;
	customOutDir?: string;
	environmentVariables?: Record<string, string>;
	deploymentId?: string;
}

async function buildStaticProject(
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

/**
 * Builds a project from a GitHub repository.
 * This is the main entry point for deployments that clones the repo and then builds it.
 */
export async function buildProject(
	repositoryId: string,
	deploymentId?: string,
	commitSha?: string,
	environmentVariables?: Record<string, string>,
	projectKind?: "static" | "dynamic",
	customBuildCommand?: string,
	customOutDir?: string,
	basePath?: string,
	isMonorepo?: boolean,
	baseDirectory?: string,
	installBase?: string,
	buildCommandInInstallBase?: boolean,
	projectId?: string,
): Promise<BuildResult> {
	const buildDir = process.env.BUILD_DIR || "/tmp/build";
	const isDynamic = projectKind === "dynamic";

	// Get projectId from deployment if not provided
	let effectiveProjectId = projectId;
	if (!effectiveProjectId && deploymentId) {
		const deployment = await db.query.deployment.findFirst({
			where: {
				id: { eq: deploymentId },
			},
		});
		if (deployment) {
			effectiveProjectId = deployment.projectId;
		}
	}

	// Use projectId for directory if available, otherwise fall back to repositoryId with timestamp
	const dirName = effectiveProjectId
		? `ploy-${isDynamic ? "dynamic" : "static"}-${effectiveProjectId}`
		: `ploy-${isDynamic ? "dynamic" : "static"}-${repositoryId}-${Date.now()}`;

	const tempDir = join(buildDir, dirName);
	const projectDir = join(tempDir, "project");

	// Use baseDirectory for the build working directory, fallback to basePath for backward compatibility
	const effectiveBaseDir = baseDirectory || basePath;
	const workingDir = effectiveBaseDir
		? join(projectDir, effectiveBaseDir)
		: projectDir;

	// Use installBase for the install directory, fallback to monorepo logic
	const installDir = installBase
		? join(projectDir, installBase)
		: isMonorepo
			? projectDir
			: workingDir;

	// Determine the directory for running the build command
	// If buildCommandInInstallBase is true and there's a custom build command, use installDir
	// Otherwise use workingDir (default behavior)
	const buildCommandDir =
		buildCommandInInstallBase && customBuildCommand ? installDir : workingDir;

	try {
		logger.info(`Starting ${isDynamic ? "dynamic" : "static"} build`, {
			repositoryId,
			tempDir,
			commitSha,
			projectKind,
			basePath,
			workingDir,
			installDir,
			isMonorepo,
		});

		await mkdir(tempDir, { recursive: true });

		const [repository] = await db
			.select()
			.from(tables.repository)
			.where(eq(tables.repository.id, repositoryId))
			.limit(1);

		if (!repository) {
			throw new Error(`Repository not found: ${repositoryId}`);
		}

		const token = await getGitHubToken(repository.userId);
		if (!token) {
			throw new Error("No GitHub token found for user");
		}

		// Get the deployment to get the branch and commitSha if not provided
		let branch = repository.defaultBranch;
		let finalCommitSha = commitSha;

		if (deploymentId && !commitSha) {
			const deployment = await db.query.deployment.findFirst({
				where: {
					id: { eq: deploymentId },
				},
			});

			if (deployment) {
				branch = deployment.branch;
				finalCommitSha = deployment.commitSha;
			}
		}

		if (!finalCommitSha) {
			throw new Error("Commit SHA is required for deployment");
		}

		await cloneOrUpdateRepository(
			repository.cloneUrl,
			token,
			projectDir,
			branch,
			finalCommitSha,
			deploymentId,
		);

		// Read ploy.yaml from the cloned repository
		const ployConfig = await readPloyConfigFromDirectory(projectDir);

		// Apply ploy.yaml settings (override passed parameters)
		let effectiveProjectKind = projectKind || "static";
		let effectiveBuildCommand = customBuildCommand;
		let effectiveOutDir = customOutDir;
		let effectiveWorkingDir = workingDir;
		let effectiveInstallDir = installDir;
		let effectiveBuildCommandDir = buildCommandDir;

		if (ployConfig) {
			// Apply kind from ploy.yaml
			if (ployConfig.kind) {
				effectiveProjectKind =
					ployConfig.kind === "static" ? "static" : "dynamic";
				logger.info("Using project kind from ploy.yaml", {
					kind: effectiveProjectKind,
				});
			}

			// Apply build command from ploy.yaml
			if (ployConfig.build) {
				effectiveBuildCommand = ployConfig.build;
				logger.info("Using build command from ploy.yaml", {
					build: effectiveBuildCommand,
				});
			}

			// Apply output directory from ploy.yaml
			if (ployConfig.out) {
				effectiveOutDir = ployConfig.out;
				logger.info("Using output directory from ploy.yaml", {
					out: effectiveOutDir,
				});
			}

			// Apply base directory from ploy.yaml (affects working directory)
			if (ployConfig.base) {
				effectiveWorkingDir = join(projectDir, ployConfig.base);
				// For monorepo, installDir stays at projectDir, otherwise use workingDir
				effectiveInstallDir = ployConfig.monorepo
					? projectDir
					: effectiveWorkingDir;
				effectiveBuildCommandDir =
					buildCommandInInstallBase && effectiveBuildCommand
						? effectiveInstallDir
						: effectiveWorkingDir;
				logger.info("Using base directory from ploy.yaml", {
					base: ployConfig.base,
					workingDir: effectiveWorkingDir,
				});
			}
		}

		// Delegate to buildFromDirectory for the actual build
		const result = await buildFromDirectory({
			projectDir: effectiveWorkingDir,
			projectKind: effectiveProjectKind,
			customBuildCommand: effectiveBuildCommand,
			customOutDir: effectiveOutDir,
			environmentVariables,
			deploymentId,
			installDir: effectiveInstallDir,
			buildCommandDir: effectiveBuildCommandDir,
		});

		if (!result.success) {
			throw new Error(result.error || "Build failed");
		}

		logger.info(
			`${isDynamic ? "Dynamic" : "Static"} build completed successfully`,
			{
				repositoryId,
				outputDir: result.outputDir,
			},
		);

		return {
			...result,
			ployConfig,
		};
	} catch (error) {
		logger.error(
			"Build failed",
			error instanceof Error ? error : new Error(String(error)),
		);

		// Only cleanup if we don't have a projectId (temporary build)
		// For projectId-based builds, preserve the directory for reuse
		if (!effectiveProjectId) {
			try {
				await rm(tempDir, { recursive: true, force: true });
			} catch (cleanupError) {
				logger.error(
					"Failed to cleanup temp directory",
					cleanupError instanceof Error
						? cleanupError
						: new Error(String(cleanupError)),
				);
			}
		} else {
			logger.info("Preserving build directory for reuse", { tempDir });
		}

		return {
			outputDir: "",
			success: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export async function cleanupDynamicBuildDirectory(
	outputDir: string,
): Promise<void> {
	try {
		const tempDir = outputDir
			.replace("/dist", "")
			.replace("/.open-next", "")
			.replace("/out", "")
			.replace("/project", "");

		// Check if this is a projectId-based directory (doesn't have timestamp)
		// Format: ploy-{dynamic|static}-{projectId} vs ploy-{dynamic|static}-{repositoryId}-{timestamp}
		const dirName = tempDir.split("/").pop() || "";
		const parts = dirName.split("-");

		// If directory name has exactly 3 parts (ploy-{type}-{id}), it's projectId-based
		// If it has 4+ parts (ploy-{type}-{id}-{timestamp}), it's temporary
		const isProjectIdBased = parts.length === 3;

		if (isProjectIdBased) {
			logger.info("Preserving projectId-based build directory", { tempDir });
			// For projectId-based builds, only clean build artifacts, not the entire directory
			// This preserves the git repository for faster subsequent builds
			return;
		}

		// For temporary builds, delete the entire directory
		await rm(tempDir, { recursive: true, force: true });
		logger.info("Cleaned up temporary build directory", { tempDir });
	} catch (error) {
		logger.error(
			"Failed to cleanup build directory",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}
