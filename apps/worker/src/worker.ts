import { Octokit } from "@octokit/rest";

import {
	closeRedisClient,
	consumeFromQueue,
	DEPLOYMENT_QUEUE,
} from "@doku/cache";
import {
	and,
	closeCachedDatabase,
	closeDatabase,
	db,
	eq,
	lt,
	tables,
} from "@doku/db";
import { logger } from "@doku/logger";

import { buildDocumentation, cleanupBuildDirectory } from "./services/build.js";
import { uploadToS3 } from "./services/upload.js";

const LOCK_DURATION_MINUTES = 5;

interface DeploymentJob {
	repositoryId: string;
	commitSha: string;
	commits?: any[];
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

async function createCommitStatus(
	octokit: Octokit,
	owner: string,
	repo: string,
	sha: string,
	state: "pending" | "success" | "failure" | "error",
	description: string,
	targetUrl?: string,
): Promise<void> {
	try {
		await octokit.rest.repos.createCommitStatus({
			owner,
			repo,
			sha,
			state,
			context: "Doku",
			description,
			...(targetUrl && { target_url: targetUrl }),
		});

		logger.info("Created commit status", {
			owner,
			repo,
			sha,
			state,
			description,
			targetUrl,
		});
	} catch (error) {
		logger.error(
			"Failed to create commit status",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

async function performDeployment(
	repositoryId: string,
	deploymentId: string,
): Promise<{ uploadedFiles: number; baseUrl: string }> {
	logger.info("Starting deployment", { repositoryId });

	const buildResult = await buildDocumentation(repositoryId);

	if (!buildResult.success) {
		await db
			.update(tables.deployment)
			.set({
				status: "failure",
				errorMessage: buildResult.error,
				completedAt: new Date(),
			})
			.where(eq(tables.deployment.id, deploymentId));

		throw new Error(`Build failed: ${buildResult.error}`);
	}

	logger.info("Build successful, starting upload", {
		repositoryId,
		outputDir: buildResult.outputDir,
	});

	// Update deployment status to uploading
	await db
		.update(tables.deployment)
		.set({
			status: "uploading",
		})
		.where(eq(tables.deployment.id, deploymentId));

	const uploadResult = await uploadToS3(buildResult.outputDir, repositoryId);

	await cleanupBuildDirectory(buildResult.outputDir);

	if (!uploadResult.success) {
		await db
			.update(tables.deployment)
			.set({
				status: "failure",
				errorMessage: uploadResult.error,
				completedAt: new Date(),
			})
			.where(eq(tables.deployment.id, deploymentId));

		throw new Error(`Upload failed: ${uploadResult.error}`);
	}

	logger.info("Deployment completed", {
		repositoryId,
		uploadedFiles: uploadResult.uploadedFiles,
		baseUrl: uploadResult.baseUrl,
	});

	// Update deployment with success
	await db
		.update(tables.deployment)
		.set({
			status: "success",
			uploadedFiles: uploadResult.uploadedFiles,
			baseUrl: uploadResult.baseUrl,
			completedAt: new Date(),
		})
		.where(eq(tables.deployment.id, deploymentId));

	return {
		uploadedFiles: uploadResult.uploadedFiles,
		baseUrl: uploadResult.baseUrl,
	};
}

async function syncRepositoryFiles(
	repositoryId: string,
	deploymentId: string,
	commits?: any[],
): Promise<number> {
	try {
		logger.info("Starting file sync", {
			repositoryId,
			commitCount: commits?.length || 0,
		});

		// Get repository info
		const [repository] = await db
			.select()
			.from(tables.repository)
			.where(eq(tables.repository.id, repositoryId))
			.limit(1);

		if (!repository) {
			logger.error("Repository not found for sync", { repositoryId });
			return 0;
		}

		// Get GitHub token for the user
		const token = await getGitHubToken(repository.userId);
		if (!token) {
			logger.error("No GitHub token found for user", {
				userId: repository.userId,
				repositoryId,
			});
			return 0;
		}

		const octokit = new Octokit({ auth: token });

		// Parse owner and repo name from full name (e.g., "owner/repo")
		const [owner, repo] = repository.fullName.split("/");

		// Get all .mdx files from the repository
		const { data: tree } = await octokit.rest.git.getTree({
			owner,
			repo,
			tree_sha: repository.defaultBranch,
			recursive: "true",
		});

		// Filter for .mdx files only
		const mdxFiles = tree.tree.filter(
			(file) =>
				file.type === "blob" &&
				file.path &&
				(file.path.endsWith(".mdx") || file.path.endsWith(".md")),
		);

		logger.info("Found MDX files", {
			repositoryId,
			fileCount: mdxFiles.length,
			files: mdxFiles.map((f) => f.path),
		});

		// Process each .mdx file
		for (const file of mdxFiles) {
			if (!file.path || !file.sha) {
				continue;
			}

			try {
				// Get file content
				const { data: fileData } = await octokit.rest.repos.getContent({
					owner,
					repo,
					path: file.path,
					ref: repository.defaultBranch,
				});

				// Ensure it's a file (not a directory)
				if ("content" in fileData && fileData.type === "file") {
					const content = Buffer.from(fileData.content, "base64").toString(
						"utf-8",
					);

					// Extract directory path from file path
					const pathSegments = file.path.split("/");
					const fileName = pathSegments[pathSegments.length - 1];

					// Upsert file in database
					await db
						.insert(tables.repositoryFile)
						.values({
							repositoryId,
							path: file.path,
							name: fileName,
							sha: file.sha,
							size: fileData.size || 0,
							content,
							contentType: file.path.endsWith(".mdx")
								? "text/mdx"
								: "text/markdown",
							lastModified: new Date(),
							branch: repository.defaultBranch,
						})
						.onConflictDoUpdate({
							target: [
								tables.repositoryFile.repositoryId,
								tables.repositoryFile.path,
								tables.repositoryFile.branch,
							],
							set: {
								sha: file.sha,
								size: fileData.size || 0,
								content,
								lastModified: new Date(),
								updatedAt: new Date(),
							},
						});

					logger.debug("Synced file", {
						repositoryId,
						path: file.path,
						size: fileData.size,
						sha: file.sha,
					});
				}
			} catch (fileError) {
				logger.error(
					`Failed to sync file ${file.path} in repository ${repositoryId}`,
					fileError instanceof Error ? fileError : new Error(String(fileError)),
				);
				// Continue with other files even if one fails
				continue;
			}
		}

		// Update repository lastSyncAt timestamp
		await db
			.update(tables.repository)
			.set({ lastSyncAt: new Date() })
			.where(eq(tables.repository.id, repositoryId));

		logger.info("File sync completed successfully", {
			repositoryId,
			syncedFiles: mdxFiles.length,
		});

		// Update deployment record
		await db
			.update(tables.deployment)
			.set({
				filesProcessed: mdxFiles.length,
				status: "building",
			})
			.where(eq(tables.deployment.id, deploymentId));

		return mdxFiles.length;
	} catch (error) {
		logger.error(
			`File sync failed for repository ${repositoryId}`,
			error instanceof Error ? error : new Error(String(error)),
		);

		// Update deployment with error
		await db
			.update(tables.deployment)
			.set({
				status: "failure",
				errorMessage: error instanceof Error ? error.message : String(error),
				completedAt: new Date(),
			})
			.where(eq(tables.deployment.id, deploymentId));

		throw error;
	}
}

async function processDeploymentJob(job: DeploymentJob): Promise<void> {
	const { repositoryId, commitSha, commits } = job;

	logger.info("Processing deployment job", {
		repositoryId,
		commitSha,
	});

	let deploymentId: string | null = null;

	try {
		// Get repository info
		const [repository] = await db
			.select()
			.from(tables.repository)
			.where(eq(tables.repository.id, repositoryId))
			.limit(1);

		if (!repository) {
			logger.error("Repository not found for deployment", { repositoryId });
			return;
		}

		// Get GitHub token for the user
		const token = await getGitHubToken(repository.userId);
		if (!token) {
			logger.error("No GitHub token found for deployment", {
				userId: repository.userId,
				repositoryId,
			});
			return;
		}

		const octokit = new Octokit({ auth: token });
		const [owner, repo] = repository.fullName.split("/");

		// Create deployment record
		const [deployment] = await db
			.insert(tables.deployment)
			.values({
				repositoryId,
				commitSha,
				status: "syncing",
				startedAt: new Date(),
			})
			.returning();

		deploymentId = deployment.id;

		// Build deployment URL
		const uiUrl = process.env.UI_URL || "http://localhost:3002";
		const deploymentUrl = `${uiUrl}/deployment/${deploymentId}`;

		// Create pending status check
		await createCommitStatus(
			octokit,
			owner,
			repo,
			commitSha,
			"pending",
			"Building documentation...",
			deploymentUrl,
		);

		// Sync files
		await syncRepositoryFiles(repositoryId, deploymentId, commits);

		// Perform deployment
		await performDeployment(repositoryId, deploymentId);

		// Mark status check as successful
		await createCommitStatus(
			octokit,
			owner,
			repo,
			commitSha,
			"success",
			"Documentation deployed successfully",
			deploymentUrl,
		);

		logger.info("Deployment job completed successfully", {
			repositoryId,
			commitSha,
			deploymentId,
		});
	} catch (error) {
		logger.error(
			"Deployment job processing failed",
			error instanceof Error ? error : new Error(String(error)),
		);

		// Try to mark status check as failed
		try {
			const [repository] = await db
				.select()
				.from(tables.repository)
				.where(eq(tables.repository.id, repositoryId))
				.limit(1);

			if (repository) {
				const token = await getGitHubToken(repository.userId);
				if (token) {
					const octokit = new Octokit({ auth: token });
					const [owner, repo] = repository.fullName.split("/");

					// Extract error message and truncate if needed (GitHub limit is 140 chars)
					const errorMessage =
						error instanceof Error ? error.message : String(error);
					const truncatedError =
						errorMessage.length > 100
							? `${errorMessage.substring(0, 97)}...`
							: errorMessage;

					const uiUrl = process.env.UI_URL || "http://localhost:3002";
					const deploymentUrl = deploymentId
						? `${uiUrl}/deployment/${deploymentId}`
						: undefined;

					await createCommitStatus(
						octokit,
						owner,
						repo,
						commitSha,
						"failure",
						`Deployment failed: ${truncatedError}`,
						deploymentUrl,
					);
				}
			}
		} catch (statusError) {
			logger.error(
				"Failed to update commit status to failure",
				statusError instanceof Error
					? statusError
					: new Error(String(statusError)),
			);
		}

		throw error;
	}
}

export function hasErrorCode(error: unknown): error is { code: string } {
	return (
		error !== null &&
		typeof error === "object" &&
		"code" in error &&
		typeof (error as any).code === "string"
	);
}

export async function acquireLock(key: string): Promise<boolean> {
	const lockExpiry = new Date(Date.now() - LOCK_DURATION_MINUTES * 60 * 1000);

	try {
		await db.transaction(async (tx) => {
			// First, delete any expired locks with the same key
			await tx
				.delete(tables.lock)
				.where(
					and(eq(tables.lock.key, key), lt(tables.lock.updatedAt, lockExpiry)),
				);

			// Then try to insert the new lock
			try {
				await tx.insert(tables.lock).values({
					key,
				});
			} catch (insertError) {
				// If the insert failed due to a unique constraint violation within the transaction,
				// another process holds the lock - throw a special error to be caught outside
				const actualError = (insertError as any)?.cause || insertError;
				if (hasErrorCode(actualError) && actualError.code === "23505") {
					throw new Error("LOCK_EXISTS");
				}
				throw insertError;
			}
		});

		return true;
	} catch (error) {
		// If we threw our special error, return false
		if (error instanceof Error && error.message === "LOCK_EXISTS") {
			return false;
		}
		// Re-throw unexpected errors so they can be handled upstream
		throw error;
	}
}

async function _releaseLock(key: string): Promise<void> {
	await db.delete(tables.lock).where(eq(tables.lock.key, key));
}

export async function processQueue(): Promise<void> {
	try {
		const messages = await consumeFromQueue(DEPLOYMENT_QUEUE);

		if (!messages || messages.length === 0) {
			return;
		}

		logger.info("Consumed messages from deployment queue", {
			count: messages.length,
			queue: DEPLOYMENT_QUEUE,
		});

		for (const message of messages) {
			try {
				const job = JSON.parse(message) as DeploymentJob;
				await processDeploymentJob(job);
			} catch (error) {
				logger.error(
					`Failed to process deployment job: ${message}`,
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		}
	} catch (error) {
		logger.error(
			"Error in processQueue",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

let isWorkerRunning = false;
let shouldStop = false;
let minutelyIntervalId: NodeJS.Timeout | null = null;
let aggregatedIntervalId: NodeJS.Timeout | null = null;

export async function startWorker() {
	if (isWorkerRunning) {
		logger.info("Worker is already running");
		return;
	}

	isWorkerRunning = true;
	shouldStop = false;
	logger.info("Starting worker application...");

	// eslint-disable-next-line no-unmodified-loop-condition
	while (!shouldStop) {
		try {
			await processQueue();

			if (!shouldStop) {
				await new Promise((resolve) => {
					setTimeout(resolve, 1000);
				});
			}
		} catch (error) {
			logger.error(
				"Error in log queue worker",
				error instanceof Error ? error : new Error(String(error)),
			);
			if (!shouldStop) {
				await new Promise((resolve) => {
					setTimeout(resolve, 5000);
				});
			}
		}
	}

	isWorkerRunning = false;
	logger.info("Worker stopped");
}

export async function stopWorker(): Promise<void> {
	if (!isWorkerRunning) {
		logger.info("Worker is not running");
		return;
	}

	logger.info("Stopping worker...");
	shouldStop = true;

	// Stop statistics calculator intervals
	if (minutelyIntervalId) {
		clearInterval(minutelyIntervalId);
		minutelyIntervalId = null;
		logger.info("Minutely history calculator stopped");
	}

	if (aggregatedIntervalId) {
		clearInterval(aggregatedIntervalId);
		aggregatedIntervalId = null;
		logger.info("Aggregated statistics calculator stopped");
	}

	const pollInterval = 100;
	const maxWaitTime = 15000; // 15 seconds timeout
	const startTime = Date.now();

	// eslint-disable-next-line no-unmodified-loop-condition
	while (isWorkerRunning) {
		if (Date.now() - startTime > maxWaitTime) {
			logger.warn("Worker stop timeout exceeded, forcing shutdown");
			break;
		}
		await new Promise((resolve) => {
			setTimeout(resolve, pollInterval);
		});
	}

	// Close database and Redis connections
	try {
		await Promise.all([
			closeDatabase(),
			closeCachedDatabase(),
			closeRedisClient(),
		]);
		logger.info("All connections closed successfully");
	} catch (error) {
		logger.error(
			"Error closing connections",
			error instanceof Error ? error : new Error(String(error)),
		);
		// Don't throw here to allow graceful shutdown to continue
	}

	logger.info("Worker stopped gracefully");
}
