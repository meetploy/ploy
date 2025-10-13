import { access, mkdir, rm, writeFile } from "fs/promises";
import { join } from "path";

import { execStream } from "@/utils/exec-stream.js";
import { detectPackageManager } from "@/utils/lockfile-detector.js";

import { and, db, eq, tables } from "@ploy/db";
import { logger } from "@ploy/logger";

interface BuildResult {
	outputDir: string;
	success: boolean;
	error?: string;
}

async function getGitHubToken(userId: string): Promise<string | null> {
	try {
		const [account] = await db
			.select()
			.from(tables.account)
			.where(
				and(
					eq(tables.account.userId, userId),
					eq(tables.account.providerId, "github"),
				),
			)
			.limit(1);

		return account?.accessToken || null;
	} catch (error) {
		logger.error(
			"Failed to get GitHub token",
			error instanceof Error ? error : new Error(String(error)),
		);
		return null;
	}
}

async function detectNextJsProject(projectDir: string): Promise<boolean> {
	const configFiles = ["next.config.ts", "next.config.mjs", "next.config.js"];

	for (const configFile of configFiles) {
		try {
			await access(join(projectDir, configFile));
			logger.info("Detected Next.js project", { configFile });
			return true;
		} catch {
			// File doesn't exist, continue checking
		}
	}

	logger.info("No Next.js configuration found");
	return false;
}

async function cloneRepository(
	cloneUrl: string,
	token: string,
	destDir: string,
	branch: string,
	deploymentId?: string,
): Promise<void> {
	const authenticatedUrl = cloneUrl.replace(
		"https://",
		`https://x-access-token:${token}@`,
	);

	logger.info("Cloning repository", { destDir, branch });

	const cloneResult = await execStream(
		`git clone --depth 1 --branch ${branch} ${authenticatedUrl} ${destDir}`,
		{
			deploymentId,
			command: "git clone",
		},
	);

	if (cloneResult.exitCode !== 0) {
		throw new Error(`Failed to clone repository: ${cloneResult.stderr}`);
	}

	logger.info("Repository cloned successfully");
}

export async function buildDynamicDocumentation(
	repositoryId: string,
	deploymentId?: string,
): Promise<BuildResult> {
	const buildDir = process.env.BUILD_DIR || "/tmp/build";
	const tempDir = join(buildDir, `ploy-dynamic-${repositoryId}-${Date.now()}`);
	const projectDir = join(tempDir, "project");

	try {
		logger.info("Starting dynamic documentation build", {
			repositoryId,
			tempDir,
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

		await cloneRepository(
			repository.cloneUrl,
			token,
			projectDir,
			repository.defaultBranch,
			deploymentId,
		);

		const isNextJs = await detectNextJsProject(projectDir);

		if (!isNextJs) {
			throw new Error("Repository is not a Next.js project");
		}

		const openNextConfig = `import { defineCloudflareConfig } from "@opennextjs/cloudflare";

export default defineCloudflareConfig({});
`;

		await writeFile(
			join(projectDir, "open-next.config.ts"),
			openNextConfig,
			"utf-8",
		);

		logger.info("Created open-next.config.ts");

		// Detect package manager and get install command
		const packageManager = await detectPackageManager(projectDir);

		logger.info("Installing dependencies", {
			packageManager: packageManager.name,
		});
		const installResult = await execStream(packageManager.installCommand, {
			cwd: projectDir,
			deploymentId,
			command: packageManager.installCommand,
		});

		if (installResult.exitCode !== 0) {
			throw new Error(
				`Failed to install dependencies: ${installResult.stderr}`,
			);
		}

		// Determine the command to add @opennextjs/cloudflare based on package manager
		const addCommand =
			packageManager.name === "npm"
				? "npm install --save-dev @opennextjs/cloudflare"
				: packageManager.name === "yarn"
					? "yarn add -D @opennextjs/cloudflare"
					: "pnpm add -D @opennextjs/cloudflare";

		logger.info("Adding @opennextjs/cloudflare", {
			packageManager: packageManager.name,
		});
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

		// Determine the command to run opennextjs-cloudflare build
		const buildCommand =
			packageManager.name === "npm"
				? "npx opennextjs-cloudflare build"
				: packageManager.name === "yarn"
					? "yarn opennextjs-cloudflare build"
					: "pnpm opennextjs-cloudflare build";

		logger.info("Running opennextjs-cloudflare build", {
			packageManager: packageManager.name,
		});
		const buildResult = await execStream(buildCommand, {
			cwd: projectDir,
			env: {
				...process.env,
				NODE_ENV: "production",
			},
			deploymentId,
			command: buildCommand,
		});

		if (buildResult.exitCode !== 0) {
			throw new Error(`Build failed: ${buildResult.stderr}`);
		}

		logger.info("Build completed");

		const outputDir = join(projectDir, ".open-next");

		try {
			await access(outputDir);
		} catch {
			throw new Error(".open-next output directory not found");
		}

		logger.info("Dynamic build completed successfully", {
			repositoryId,
			outputDir,
		});

		return {
			outputDir,
			success: true,
		};
	} catch (error) {
		logger.error(
			"Dynamic build failed",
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

export async function cleanupDynamicBuildDirectory(
	outputDir: string,
): Promise<void> {
	try {
		const tempDir = outputDir
			.replace("/.open-next", "")
			.replace("/project", "");
		await rm(tempDir, { recursive: true, force: true });
		logger.info("Cleaned up dynamic build directory", { tempDir });
	} catch (error) {
		logger.error(
			"Failed to cleanup dynamic build directory",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}
