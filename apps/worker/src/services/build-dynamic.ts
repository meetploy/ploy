import { exec } from "child_process";
import { access, mkdir, rm, writeFile } from "fs/promises";
import { join } from "path";
import { promisify } from "util";

import { and, db, eq, tables } from "@doku/db";
import { logger } from "@doku/logger";

const execAsync = promisify(exec);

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
): Promise<void> {
	const authenticatedUrl = cloneUrl.replace(
		"https://",
		`https://x-access-token:${token}@`,
	);

	logger.info("Cloning repository", { destDir, branch });

	await execAsync(
		`git clone --depth 1 --branch ${branch} ${authenticatedUrl} ${destDir}`,
	);

	logger.info("Repository cloned successfully");
}

export async function buildDynamicDocumentation(
	repositoryId: string,
): Promise<BuildResult> {
	const tempDir = join("/tmp", `doku-dynamic-${repositoryId}-${Date.now()}`);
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

		logger.info("Installing dependencies");
		await execAsync("pnpm install", { cwd: projectDir });

		logger.info("Adding @opennextjs/cloudflare");
		await execAsync("pnpm add -D @opennextjs/cloudflare", {
			cwd: projectDir,
		});

		logger.info("Running opennextjs-cloudflare preview");
		const { stdout, stderr } = await execAsync(
			"pnpm opennextjs-cloudflare preview",
			{
				cwd: projectDir,
				env: {
					...process.env,
					NODE_ENV: "production",
				},
			},
		);

		logger.info("Build output", { stdout, stderr });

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
