import { access, mkdir, readdir, readFile, rm, writeFile } from "fs/promises";
import { join } from "path";

import { execStream } from "@/utils/exec-stream.js";
import { detectPackageManager } from "@/utils/lockfile-detector.js";

import {
	db,
	DeploymentLogLevel,
	eq,
	getGitHubAppInstallationToken,
	getGitHubToken,
	tables,
} from "@ploy/db";
import { logger } from "@ploy/logger";

async function addLogEntry(
	deploymentId: string,
	level: DeploymentLogLevel,
	message: string,
	command?: string,
): Promise<void> {
	try {
		await db.insert(tables.deploymentLog).values({
			deploymentId,
			level,
			message,
			command,
		});
	} catch (error) {
		logger.error(
			"Failed to add log entry",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

async function deleteNodeModulesFromDir(dirPath: string): Promise<number> {
	let deletedCount = 0;
	const entries = await readdir(dirPath, { withFileTypes: true });

	for (const entry of entries) {
		const fullPath = join(dirPath, entry.name);

		if (entry.isDirectory()) {
			if (entry.name === "node_modules") {
				await rm(fullPath, { recursive: true, force: true });
				deletedCount++;
				logger.debug("Deleted node_modules directory", { path: fullPath });
			} else {
				deletedCount += await deleteNodeModulesFromDir(fullPath);
			}
		}
	}

	return deletedCount;
}

interface BuildResult {
	outputDir: string;
	success: boolean;
	error?: string;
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

	// Check if directory already exists
	let dirExists = false;
	try {
		await access(destDir);
		dirExists = true;
		logger.info("Repository directory already exists, fetching latest data", {
			destDir,
		});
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

export async function buildDynamic(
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

		// Try to get GitHub App installation token first, fall back to user token
		let token = await getGitHubAppInstallationToken(repositoryId);
		if (!token) {
			logger.warn(
				"No GitHub App installation token available, falling back to user token",
				{
					repositoryId,
				},
			);
			token = await getGitHubToken(repository.userId);
			if (!token) {
				throw new Error("No GitHub token found for user");
			}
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

		// Detect package manager and get install command
		// For monorepo, detect from root but for others from working dir
		const packageManager = await detectPackageManager(installDir);

		if (deploymentId) {
			const installMessage = isMonorepo
				? `Installing dependencies with ${packageManager.name} in monorepo root...`
				: `Installing dependencies with ${packageManager.name}...`;
			await addLogEntry(deploymentId, DeploymentLogLevel.INFO, installMessage);
		}

		logger.info("Installing dependencies", {
			packageManager: packageManager.name,
			installDir,
			isMonorepo,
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

		if (isDynamic) {
			const nextConfigFile = await detectNextJsProject(workingDir);

			if (!nextConfigFile) {
				throw new Error("Repository is not a Next.js project");
			}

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
					? "npm install --save-dev @opennextjs/cloudflare@1.9.1"
					: packageManager.name === "yarn"
						? "yarn add -D @opennextjs/cloudflare@1.9.1"
						: isPnpmWorkspace
							? "pnpm add -w -D @opennextjs/cloudflare@1.9.1"
							: "pnpm add -D @opennextjs/cloudflare@1.9.1";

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
		}

		let outputDir: string;

		if (isDynamic) {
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
				customBuildCommand
					? "Running custom build command"
					: "Running next build",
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

			outputDir = join(workingDir, ".open-next");

			// Log .open-next directory size
			const openNextDuCommand = "du -sh .open-next";
			const openNextDuResult = await execStream(openNextDuCommand, {
				cwd: workingDir,
				deploymentId,
				command: openNextDuCommand,
			});

			if (openNextDuResult.exitCode === 0) {
				const openNextSizeOutput = openNextDuResult.stdout.trim();
				logger.info(".open-next directory size", { size: openNextSizeOutput });

				if (deploymentId) {
					await addLogEntry(
						deploymentId,
						DeploymentLogLevel.INFO,
						`.open-next directory size: ${openNextSizeOutput}`,
						openNextDuCommand,
					);
				}
			}

			// Remove node_modules from .open-next directory
			if (deploymentId) {
				await addLogEntry(
					deploymentId,
					DeploymentLogLevel.INFO,
					"Removing node_modules from .open-next...",
				);
			}

			logger.info("Removing node_modules from .open-next directory", {
				outputDir,
			});

			const deleteStartTime = Date.now();
			const deletedCount = await deleteNodeModulesFromDir(outputDir);
			const deleteDuration = Date.now() - deleteStartTime;

			logger.info("Removed node_modules directories from .open-next", {
				count: deletedCount,
				duration: `${deleteDuration}ms`,
			});

			if (deploymentId) {
				await addLogEntry(
					deploymentId,
					DeploymentLogLevel.INFO,
					`Removed ${deletedCount} node_modules directories in ${deleteDuration}ms`,
				);
			}

			// Log folder sizes after node_modules removal
			const nextDuAfterCommand = "du -sh .next";
			const nextDuAfterResult = await execStream(nextDuAfterCommand, {
				cwd: workingDir,
				deploymentId,
				command: nextDuAfterCommand,
			});

			if (nextDuAfterResult.exitCode === 0) {
				const nextSizeAfter = nextDuAfterResult.stdout.trim();
				logger.info(".next directory size after node_modules removal", {
					size: nextSizeAfter,
				});

				if (deploymentId) {
					await addLogEntry(
						deploymentId,
						DeploymentLogLevel.INFO,
						`.next directory size after cleanup: ${nextSizeAfter}`,
						nextDuAfterCommand,
					);
				}
			}

			const openNextDuAfterCommand = "du -sh .open-next";
			const openNextDuAfterResult = await execStream(openNextDuAfterCommand, {
				cwd: workingDir,
				deploymentId,
				command: openNextDuAfterCommand,
			});

			if (openNextDuAfterResult.exitCode === 0) {
				const openNextSizeAfter = openNextDuAfterResult.stdout.trim();
				logger.info(".open-next directory size after node_modules removal", {
					size: openNextSizeAfter,
				});

				if (deploymentId) {
					await addLogEntry(
						deploymentId,
						DeploymentLogLevel.INFO,
						`.open-next directory size after cleanup: ${openNextSizeAfter}`,
						openNextDuAfterCommand,
					);
				}
			}

			try {
				await access(outputDir);
				const openNextContents = await readdir(outputDir);
				logger.info(".open-next directory contents", {
					outputDir,
					contents: openNextContents,
					count: openNextContents.length,
				});

				if (deploymentId) {
					await addLogEntry(
						deploymentId,
						DeploymentLogLevel.INFO,
						`.open-next directory contains ${openNextContents.length} items: ${openNextContents.join(", ")}`,
					);
				}
			} catch (error) {
				logger.error(
					".open-next directory not found or not accessible",
					error instanceof Error ? error : new Error(String(error)),
				);
				throw new Error(
					`.open-next output directory not found at ${outputDir}: ${error}`,
				);
			}
		} else {
			// Static build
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

			outputDir = join(workingDir, customOutDir || "out");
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
				repositoryId,
				outputDir,
			},
		);

		return {
			outputDir,
			success: true,
		};
	} catch (error) {
		logger.error(
			"Dynamic build failed",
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
