import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { execStream } from "@/utils/exec-stream.js";

import { db, eq, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { GITHUB_AUTH_ERROR_MESSAGE } from "@meetploy/shared";

import { buildCheckout, type BuildResult } from "./build.js";
import { resolveCloneCredentials } from "./clone-credentials.js";
import { cloneOrUpdateRepository } from "./git-operations.js";

async function recordFilesProcessed(
	projectDir: string,
	deploymentId: string,
): Promise<void> {
	const result = await execStream(["git", "ls-files"], { cwd: projectDir });
	if (result.exitCode !== 0) {
		return;
	}
	const filesProcessed = result.stdout.split("\n").filter(Boolean).length;
	await db
		.update(tables.deployment)
		.set({ filesProcessed })
		.where(eq(tables.deployment.id, deploymentId));
}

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
	ployConfigPath?: string,
): Promise<BuildResult> {
	const buildDir = process.env.BUILD_DIR ?? "/tmp/build";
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
		: `ploy-${isDynamic ? "dynamic" : "static"}-${repositoryId}-${String(Date.now())}`;

	const tempDir = join(buildDir, dirName);
	const projectDir = join(tempDir, "project");

	// Use baseDirectory for the build working directory, fallback to basePath for backward compatibility

	try {
		logger.info(`Starting ${isDynamic ? "dynamic" : "static"} build`, {
			repositoryId,
			tempDir,
			commitSha,
			projectKind,
			basePath,
			ployConfigPath,
			isMonorepo,
		});

		logger.info("Creating temp directory", { tempDir });
		await mkdir(tempDir, { recursive: true });
		logger.info("Temp directory created", { tempDir });

		logger.info("Fetching repository from database", { repositoryId });
		const repository = await db.query.repository.findFirst({
			where: { id: { eq: repositoryId } },
		});
		logger.info("Repository fetched", { repositoryId, found: !!repository });

		if (!repository) {
			throw new Error(`Repository not found: ${repositoryId}`);
		}

		const credentials = await resolveCloneCredentials(repository);
		if (!credentials) {
			throw new Error(GITHUB_AUTH_ERROR_MESSAGE);
		}

		// Get the deployment to get the branch and commitSha if not provided
		let branch = repository.defaultBranch;
		let finalCommitSha = commitSha;

		if (deploymentId) {
			const deployment = await db.query.deployment.findFirst({
				where: {
					id: { eq: deploymentId },
				},
			});

			if (deployment) {
				branch = deployment.branch;
				finalCommitSha ??= deployment.commitSha;
			}
		}

		if (!finalCommitSha) {
			throw new Error("Commit SHA is required for deployment");
		}

		await cloneOrUpdateRepository(
			credentials.cloneUrl,
			credentials.auth,
			projectDir,
			branch,
			finalCommitSha,
			deploymentId,
		);

		if (deploymentId) {
			await recordFilesProcessed(projectDir, deploymentId);
		}

		return await buildCheckout({
			projectDir,
			deploymentId,
			environmentVariables,
			projectKind,
			customBuildCommand,
			customOutDir,
			basePath,
			isMonorepo,
			baseDirectory,
			installBase,
			buildCommandInInstallBase,
			ployConfigPath,
		});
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
