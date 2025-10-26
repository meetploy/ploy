import { copyFile, mkdir, readdir, rm, writeFile } from "fs/promises";
import { join } from "path";

import { Octokit } from "@octokit/rest";

import { execStream } from "@/utils/exec-stream.js";
import { detectPackageManager } from "@/utils/lockfile-detector.js";

import { db, DeploymentLogLevel, eq, getGitHubToken, tables } from "@ploy/db";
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

interface BuildResult {
	outputDir: string;
	success: boolean;
	error?: string;
}

async function copyDirectory(src: string, dest: string): Promise<void> {
	await mkdir(dest, { recursive: true });
	const entries = await readdir(src, { withFileTypes: true });

	for (const entry of entries) {
		const srcPath = join(src, entry.name);
		const destPath = join(dest, entry.name);

		if (entry.isDirectory()) {
			if (
				entry.name === "node_modules" ||
				entry.name === ".next" ||
				entry.name === "out" ||
				entry.name === ".source"
			) {
				continue;
			}
			await copyDirectory(srcPath, destPath);
		} else {
			await copyFile(srcPath, destPath);
		}
	}
}

export async function buildStatic(
	repositoryId: string,
	deploymentId?: string,
	commitSha?: string,
	environmentVariables?: Record<string, string>,
	customBuildCommand?: string,
	customOutDir?: string,
): Promise<BuildResult> {
	const tempDir = join("/tmp", `ploy-build-${repositoryId}-${Date.now()}`);
	const builderDir = join(process.cwd(), "../../builder");
	const contentDir = join(tempDir, "content");

	try {
		logger.info("Starting documentation build", {
			repositoryId,
			tempDir,
			commitSha,
		});

		await mkdir(tempDir, { recursive: true });
		await copyDirectory(builderDir, tempDir);

		logger.info("Copied builder template to temp directory", { tempDir });

		await mkdir(contentDir, { recursive: true });

		// Get repository info
		const [repository] = await db
			.select()
			.from(tables.repository)
			.where(eq(tables.repository.id, repositoryId))
			.limit(1);

		if (!repository) {
			throw new Error(`Repository not found: ${repositoryId}`);
		}

		// Get GitHub token for the user
		const token = await getGitHubToken(repository.userId);
		if (!token) {
			throw new Error("No GitHub token found for user");
		}

		const octokit = new Octokit({ auth: token });

		// Parse owner and repo name from full name (e.g., "owner/repo")
		const [owner, repo] = repository.fullName.split("/");

		// Determine which commit to use (provided commitSha or default branch)
		const treeSha = commitSha || repository.defaultBranch;

		// Get all .mdx files from the repository at the specific commit
		const { data: tree } = await octokit.rest.git.getTree({
			owner,
			repo,
			tree_sha: treeSha,
			recursive: "true",
		});

		// Filter for .mdx and .md files only, excluding README.md
		const mdxFiles = tree.tree.filter(
			(file) =>
				file.type === "blob" &&
				file.path &&
				(file.path.endsWith(".mdx") || file.path.endsWith(".md")) &&
				!file.path.toLowerCase().endsWith("readme.md"),
		);

		if (mdxFiles.length === 0) {
			logger.warn("No documentation files found for repository", {
				repositoryId,
			});
			throw new Error("No documentation files found to build");
		}

		logger.info("Fetching and writing documentation files", {
			fileCount: mdxFiles.length,
		});

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				DeploymentLogLevel.INFO,
				`Fetching ${mdxFiles.length} documentation files...`,
			);
		}

		// Fetch and write each file
		for (const file of mdxFiles) {
			if (!file.path) {
				continue;
			}

			try {
				// Get file content from GitHub at the specific commit
				const { data: fileData } = await octokit.rest.repos.getContent({
					owner,
					repo,
					path: file.path,
					ref: treeSha,
				});

				// Ensure it's a file (not a directory)
				if ("content" in fileData && fileData.type === "file") {
					const content = Buffer.from(fileData.content, "base64").toString(
						"utf-8",
					);

					const filePath = join(contentDir, file.path);
					const fileDir = join(
						contentDir,
						file.path.split("/").slice(0, -1).join("/"),
					);

					await mkdir(fileDir, { recursive: true });
					await writeFile(filePath, content, "utf-8");

					logger.debug("Fetched and wrote file", { path: file.path });
				}
			} catch (fileError) {
				logger.error(
					`Failed to fetch file ${file.path}`,
					fileError instanceof Error ? fileError : new Error(String(fileError)),
				);
				throw fileError;
			}
		}

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				DeploymentLogLevel.INFO,
				`Fetched ${mdxFiles.length} files successfully`,
			);
		}

		// Detect package manager and get install command
		const packageManager = await detectPackageManager(tempDir);

		if (deploymentId) {
			await addLogEntry(
				deploymentId,
				DeploymentLogLevel.INFO,
				`Installing dependencies with ${packageManager.name}...`,
			);
		}

		logger.info("Installing dependencies", {
			packageManager: packageManager.name,
		});

		const installStartTime = Date.now();
		const installResult = await execStream(packageManager.installCommand, {
			cwd: tempDir,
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

		// Determine the build command based on custom command or package manager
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
			cwd: tempDir,
			env: {
				...process.env,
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

		const outputDir = join(tempDir, customOutDir || "out");

		logger.info("Build completed successfully", {
			repositoryId,
			outputDir,
			customOutDir: customOutDir || null,
		});

		return {
			outputDir,
			success: true,
		};
	} catch (error) {
		logger.error(
			"Build failed",
			error instanceof Error ? error : new Error(String(error)),
		);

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

		return {
			outputDir: "",
			success: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export async function cleanupBuildDirectory(outputDir: string): Promise<void> {
	try {
		const tempDir = outputDir.replace("/out", "");
		await rm(tempDir, { recursive: true, force: true });
		logger.info("Cleaned up build directory", { tempDir });
	} catch (error) {
		logger.error(
			"Failed to cleanup build directory",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}
