import { OpenAPIHono } from "@hono/zod-openapi";
import { Octokit } from "@octokit/rest";
import { Webhooks } from "@octokit/webhooks";

import { db, eq, and, tables } from "@doku/db";
import { logger } from "@doku/logger";

import type { ServerTypes } from "@/vars.js";
import type { PushEvent, RepositoryEvent } from "@octokit/webhooks-types";

const webhooks = new Webhooks({
	secret: process.env.GITHUB_WEBHOOK_SECRET || "your-webhook-secret",
});

export const githubWebhook = new OpenAPIHono<ServerTypes>();

const getGitHubToken = async (userId: string): Promise<string | null> => {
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
};

async function findUserByRepository(
	repositoryId: number,
): Promise<string | null> {
	try {
		const [repository] = await db
			.select()
			.from(tables.repository)
			.where(eq(tables.repository.githubId, repositoryId))
			.limit(1);

		return repository?.userId || null;
	} catch (error) {
		logger.error(
			"Failed to find user by repository",
			error instanceof Error ? error : new Error(String(error)),
		);
		return null;
	}
}

async function findUserByGitHubAccount(
	githubAccountId: number,
): Promise<string | null> {
	try {
		const [account] = await db
			.select()
			.from(tables.account)
			.where(
				and(
					eq(tables.account.providerId, "github"),
					eq(tables.account.accountId, githubAccountId.toString()),
				),
			)
			.limit(1);

		return account?.userId || null;
	} catch (error) {
		logger.error(
			"Failed to find user by GitHub account",
			error instanceof Error ? error : new Error(String(error)),
		);
		return null;
	}
}

async function upsertRepository(
	repoData: any,
	userId: string,
): Promise<string> {
	const repositoryData = {
		githubId: repoData.id,
		name: repoData.name,
		fullName: repoData.full_name,
		description: repoData.description || null,
		private: repoData.private || false,
		defaultBranch: repoData.default_branch || "main",
		language: repoData.language || null,
		stargazersCount: repoData.stargazers_count || 0,
		forksCount: repoData.forks_count || 0,
		openIssuesCount: repoData.open_issues_count || 0,
		url: repoData.html_url || `https://github.com/${repoData.full_name}`,
		cloneUrl:
			repoData.clone_url || `https://github.com/${repoData.full_name}.git`,
		sshUrl: repoData.ssh_url || `git@github.com:${repoData.full_name}.git`,
		pushedAt: repoData.pushed_at ? new Date(repoData.pushed_at) : null,
		userId,
		lastSyncAt: new Date(),
	};

	try {
		// Try to find existing repository
		const [existing] = await db
			.select()
			.from(tables.repository)
			.where(eq(tables.repository.githubId, repoData.id))
			.limit(1);

		if (existing) {
			// Update existing repository
			await db
				.update(tables.repository)
				.set(repositoryData)
				.where(eq(tables.repository.id, existing.id));
			return existing.id;
		} else {
			// Insert new repository
			const [newRepo] = await db
				.insert(tables.repository)
				.values(repositoryData)
				.returning();
			return newRepo.id;
		}
	} catch (error) {
		logger.error(
			"Failed to upsert repository",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

async function storeWebhookEvent(
	repositoryId: string,
	eventType: string,
	action: string | undefined,
	deliveryId: string,
	signature: string,
	payload: any,
): Promise<void> {
	try {
		await db.insert(tables.githubWebhook).values({
			githubId: payload.repository?.id?.toString() || deliveryId,
			repositoryId,
			eventType,
			action: action || null,
			deliveryId,
			signature,
			payload,
			processed: true,
			processedAt: new Date(),
		});
	} catch (error) {
		logger.error(
			"Failed to store webhook event",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

async function createCommitStatus(
	octokit: Octokit,
	owner: string,
	repo: string,
	sha: string,
	state: "pending" | "success" | "failure" | "error",
	description: string,
): Promise<void> {
	try {
		await octokit.rest.repos.createCommitStatus({
			owner,
			repo,
			sha,
			state,
			context: "Doku",
			description,
		});

		logger.info("Created commit status", {
			owner,
			repo,
			sha,
			state,
			description,
		});
	} catch (error) {
		logger.error(
			"Failed to create commit status",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

async function performDeployment(repositoryId: string): Promise<void> {
	logger.info("Starting deployment", { repositoryId });
	// No-op for now - this will be implemented later
	await new Promise((resolve) => {
		setTimeout(() => {
			resolve(undefined);
		}, 100);
	});
	logger.info("Deployment completed", { repositoryId });
}

async function syncRepositoryFiles(
	repositoryId: string,
	commits?: any[],
): Promise<void> {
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
			return;
		}

		// Get GitHub token for the user
		const token = await getGitHubToken(repository.userId);
		if (!token) {
			logger.error("No GitHub token found for user", {
				userId: repository.userId,
				repositoryId,
			});
			return;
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
	} catch (error) {
		logger.error(
			`File sync failed for repository ${repositoryId}`,
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

githubWebhook.post("/webhook", async (c) => {
	const eventType = c.req.header("x-github-event");
	const deliveryId = c.req.header("x-github-delivery");
	const signature = c.req.header("x-hub-signature-256");

	if (!eventType || !deliveryId || !signature) {
		return c.json({ error: "Missing required headers" }, 400);
	}

	try {
		const body = await c.req.text();
		const payload = JSON.parse(body);
		logger.debug("Webhook payload received", { deliveryId, eventType });

		// Verify webhook signature
		const isValid = webhooks.verify(body, signature);
		if (!isValid) {
			logger.warn("Invalid webhook signature", { deliveryId, eventType });
			return c.json({ error: "Invalid signature" }, 400);
		}

		// Check if we already processed this webhook (deduplication)
		const [existingWebhook] = await db
			.select()
			.from(tables.githubWebhook)
			.where(eq(tables.githubWebhook.deliveryId, deliveryId))
			.limit(1);

		if (existingWebhook) {
			logger.info("Webhook already processed", { deliveryId, eventType });
			return c.json({ message: "Webhook already processed", processed: false });
		}

		// Handle different event types
		let repositoryId: string | null = null;
		let userId: string | null = null;

		// Extract repository information and find associated user
		if (payload.repository) {
			userId = await findUserByRepository(payload.repository.id);

			if (!userId) {
				logger.warn("Repository not found or not associated with user", {
					repositoryId: payload.repository.id,
					deliveryId,
					eventType,
				});
				return c.json({ error: "Repository not found" }, 404);
			}

			// Upsert repository data
			repositoryId = await upsertRepository(payload.repository, userId);
		}

		// For installation_repositories events, handle multiple repositories
		if (eventType === "installation_repositories" && payload.installation) {
			// Find user by GitHub installation account
			userId = await findUserByGitHubAccount(payload.installation.account.id);

			if (!userId) {
				logger.warn(
					"Installation account not found or not associated with user",
					{
						accountId: payload.installation.account.id,
						login: payload.installation.account.login,
						deliveryId,
						eventType,
					},
				);
				return c.json({ error: "Installation account not found" }, 404);
			}

			// Process added repositories
			if (payload.repositories_added && payload.repositories_added.length > 0) {
				for (const repo of payload.repositories_added) {
					const repoId = await upsertRepository(repo, userId);
					if (!repositoryId) {
						repositoryId = repoId; // Use the first repository for webhook storage
					}
				}
			}

			// Process removed repositories (mark as deleted or remove)
			if (
				payload.repositories_removed &&
				payload.repositories_removed.length > 0
			) {
				for (const repo of payload.repositories_removed) {
					try {
						await db
							.update(tables.repository)
							.set({ status: "deleted", lastSyncAt: new Date() })
							.where(eq(tables.repository.githubId, repo.id));

						logger.info("Repository marked as deleted", {
							repositoryId: repo.id,
							fullName: repo.full_name,
						});
					} catch (error) {
						logger.error(
							"Failed to mark repository as deleted",
							error instanceof Error ? error : new Error(String(error)),
						);
					}
				}
			}
		}

		if (!repositoryId) {
			return c.json({ error: "No repository data in webhook" }, 400);
		}

		// Store the webhook event
		await storeWebhookEvent(
			repositoryId,
			eventType,
			payload.action,
			deliveryId,
			signature,
			payload,
		);

		// Handle specific event types
		switch (eventType) {
			case "push": {
				const pushPayload = payload as PushEvent;
				logger.info("Processing push event", {
					repository: pushPayload.repository.full_name,
					ref: pushPayload.ref,
					commits: pushPayload.commits.length,
					deliveryId,
				});

				// Sync files if this is a push to the default branch
				if (
					pushPayload.ref ===
					`refs/heads/${pushPayload.repository.default_branch}`
				) {
					const [repository] = await db
						.select()
						.from(tables.repository)
						.where(eq(tables.repository.id, repositoryId))
						.limit(1);

					if (!repository) {
						logger.error("Repository not found for push event", {
							repositoryId,
						});
						break;
					}

					const token = await getGitHubToken(repository.userId);
					if (!token) {
						logger.error("No GitHub token found for push event", {
							userId: repository.userId,
							repositoryId,
						});
						break;
					}

					const octokit = new Octokit({ auth: token });
					const [owner, repo] = repository.fullName.split("/");
					const commitSha = pushPayload.after;

					try {
						// Create pending status check
						await createCommitStatus(
							octokit,
							owner,
							repo,
							commitSha,
							"pending",
							"Deploying documentation...",
						);

						// Sync files
						await syncRepositoryFiles(repositoryId, pushPayload.commits);

						// Perform deployment (no-op for now)
						await performDeployment(repositoryId);

						// Mark status check as successful
						await createCommitStatus(
							octokit,
							owner,
							repo,
							commitSha,
							"success",
							"Documentation deployed successfully",
						);
					} catch (error) {
						logger.error(
							"Push event processing failed",
							error instanceof Error ? error : new Error(String(error)),
						);

						// Mark status check as failed
						try {
							await createCommitStatus(
								octokit,
								owner,
								repo,
								commitSha,
								"failure",
								"Documentation deployment failed",
							);
						} catch (statusError) {
							logger.error(
								"Failed to update commit status to failure",
								statusError instanceof Error
									? statusError
									: new Error(String(statusError)),
							);
						}
					}
				}
				break;
			}

			case "repository": {
				const repoPayload = payload as RepositoryEvent;
				logger.info("Processing repository event", {
					action: repoPayload.action,
					repository: repoPayload.repository.full_name,
					deliveryId,
				});
				break;
			}

			case "installation_repositories": {
				logger.info("Processing installation repositories event", {
					action: payload.action,
					repositoriesAdded: payload.repositories_added?.length || 0,
					repositoriesRemoved: payload.repositories_removed?.length || 0,
					deliveryId,
				});
				// Repository processing is handled above in the main logic
				break;
			}

			default: {
				logger.info("Unhandled webhook event type", { eventType, deliveryId });
				break;
			}
		}

		logger.info("Webhook processed successfully", {
			eventType,
			deliveryId,
			repositoryId,
			action: payload.action,
		});

		return c.json({
			message: "Webhook processed successfully",
			processed: true,
		});
	} catch (error) {
		logger.error(
			"Webhook processing failed",
			error instanceof Error ? error : new Error(String(error)),
		);

		// Try to store the failed webhook event
		if (deliveryId && signature) {
			try {
				const body = await c.req.text();
				const payload = JSON.parse(body);

				if (payload.repository) {
					const userId = await findUserByRepository(payload.repository.id);
					if (userId) {
						const repositoryId = await upsertRepository(
							payload.repository,
							userId,
						);
						await db.insert(tables.githubWebhook).values({
							githubId: payload.repository?.id?.toString() || deliveryId,
							repositoryId,
							eventType: eventType || "unknown",
							action: payload.action || null,
							deliveryId,
							signature,
							payload,
							processed: false,
							errorMessage:
								error instanceof Error ? error.message : String(error),
						});
					}
				}
			} catch (storeError) {
				logger.error(
					"Failed to store failed webhook",
					storeError instanceof Error
						? storeError
						: new Error(String(storeError)),
				);
			}
		}

		return c.json({ error: "Internal server error" }, 500);
	}
});
