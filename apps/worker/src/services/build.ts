import { exec } from "child_process";
import { copyFile, mkdir, readdir, rm, writeFile } from "fs/promises";
import { join } from "path";
import { promisify } from "util";

import { db } from "@doku/db";
import { logger } from "@doku/logger";

const execAsync = promisify(exec);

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

export async function buildDocumentation(
	repositoryId: string,
): Promise<BuildResult> {
	const tempDir = join("/tmp", `doku-build-${repositoryId}-${Date.now()}`);
	const builderDir = join(process.cwd(), "../../builder");
	const contentDir = join(tempDir, "content");

	try {
		logger.info("Starting documentation build", {
			repositoryId,
			tempDir,
		});

		await mkdir(tempDir, { recursive: true });
		await copyDirectory(builderDir, tempDir);

		logger.info("Copied builder template to temp directory", { tempDir });

		await mkdir(contentDir, { recursive: true });

		const files = await db.query.repositoryFile.findMany({
			where: { repositoryId: { eq: repositoryId } },
		});

		if (files.length === 0) {
			logger.warn("No files found for repository", { repositoryId });
			throw new Error("No files found to build documentation");
		}

		logger.info("Writing MDX files to content directory", {
			fileCount: files.length,
		});

		for (const file of files) {
			if (!file.path || !file.content) {
				logger.warn("Invalid file data found for repository", {
					repositoryId,
					fileId: file.id,
				});
				continue;
			}

			const filePath = join(contentDir, file.path);
			const fileDir = join(
				contentDir,
				file.path.split("/").slice(0, -1).join("/"),
			);

			await mkdir(fileDir, { recursive: true });
			await writeFile(filePath, file.content, "utf-8");

			logger.debug("Wrote file", { path: file.path });
		}

		logger.info("Installing dependencies");
		await execAsync("pnpm install", { cwd: tempDir });

		logger.info("Running next build");
		const { stdout, stderr } = await execAsync("pnpm run build", {
			cwd: tempDir,
			env: {
				...process.env,
				NODE_ENV: "production",
			},
		});

		logger.info("Build output", { stdout, stderr });

		const outputDir = join(tempDir, "out");

		logger.info("Build completed successfully", {
			repositoryId,
			outputDir,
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
