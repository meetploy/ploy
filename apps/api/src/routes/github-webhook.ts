import { OpenAPIHono } from "@hono/zod-openapi";
import { Octokit } from "@octokit/rest";
import { Webhooks } from "@octokit/webhooks";

import { createPendingDeployment } from "@/services/deployment.js";
import { scanRepositoryForPloyProjects } from "@/services/repo-scan.js";

import {
	and,
	db,
	DeploymentStatus,
	eq,
	getGitHubAppInstallationToken,
	getGitHubToken,
	ProjectStatus,
	RepositoryStatus,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	getMaxBranchLength,
	getUiUrl,
	sanitizeBranchForUrl,
} from "@meetploy/shared";
import { createOrUpdateConsolidatedPrComment } from "@meetploy/tools";

import type { ServerTypes } from "@/vars.js";
import type { ProjectDeploymentInfo } from "@meetploy/tools";
import type {
	InstallationEvent,
	InstallationRepositoriesEvent,
	PullRequestEvent,
	PushEvent,
	RepositoryEvent,
} from "@octokit/webhooks-types";

export const githubWebhook = new OpenAPIHono<ServerTypes>();

async function findUserByRepository(
	repositoryId: number,
): Promise<string | null> {
	try {
		const repository = await db.query.repository.findFirst({
			where: {
				githubId: {
					eq: repositoryId,
				},
			},
		});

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
		const account = await db.query.account.findFirst({
			where: {
				providerId: {
					eq: "github",
				},
				accountId: {
					eq: githubAccountId.toString(),
				},
			},
		});

		return account?.userId || null;
	} catch (error) {
		logger.error(
			"Failed to find user by GitHub account",
			error instanceof Error ? error : new Error(String(error)),
		);
		return null;
	}
}

async function upsertGitHubInstallation(
	installationData: any,
	userId: string,
): Promise<string> {
	try {
		const existing = await db.query.githubInstallation.findFirst({
			where: {
				githubInstallationId: {
					eq: installationData.id || installationData.installation.id,
				},
				deleted: false,
			},
		});

		const installation = installationData.installation || installationData;
		const installationRecord = {
			githubInstallationId: installation.id,
			userId,
			githubAccountId: installation.account.id.toString(),
			githubAccountLogin: installation.account.login,
			appId: installation.app_id,
			appSlug: installation.app_slug,
			targetType: installation.target_type,
			permissions: installation.permissions || {},
			events: installation.events || [],
			suspendedAt: installation.suspended_at
				? new Date(installation.suspended_at)
				: null,
		};

		if (existing) {
			await db
				.update(tables.githubInstallation)
				.set(installationRecord)
				.where(eq(tables.githubInstallation.id, existing.id));
			return existing.id;
		} else {
			const [newInstallation] = await db
				.insert(tables.githubInstallation)
				.values(installationRecord)
				.returning();
			return newInstallation.id;
		}
	} catch (error) {
		logger.error(
			"Failed to upsert GitHub installation",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

async function upsertRepository(
	repoData: any,
	userId: string,
	githubInstallationId?: string,
): Promise<string> {
	const baseRepositoryData = {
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
		status: RepositoryStatus.ACTIVE,
		lastSyncAt: new Date(),
	};

	try {
		// Try to find existing repository
		const existing = await db.query.repository.findFirst({
			where: {
				githubId: {
					eq: repoData.id,
				},
			},
		});

		if (existing) {
			// Update existing repository
			const updateData =
				githubInstallationId !== undefined
					? { ...baseRepositoryData, githubInstallationId }
					: baseRepositoryData;

			await db
				.update(tables.repository)
				.set(updateData)
				.where(eq(tables.repository.id, existing.id));
			return existing.id;
		} else {
			// Insert new repository
			const [newRepo] = await db
				.insert(tables.repository)
				.values({
					...baseRepositoryData,
					githubInstallationId: githubInstallationId || null,
				})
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
			context: "Ploy",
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

async function findPullRequestForCommit(
	octokit: Octokit,
	owner: string,
	repo: string,
	sha: string,
): Promise<number | null> {
	try {
		const { data: prs } =
			await octokit.rest.repos.listPullRequestsAssociatedWithCommit({
				owner,
				repo,
				commit_sha: sha,
			});

		const openPr = prs.find((pr) => pr.state === "open");
		if (openPr) {
			logger.info("Found open PR for commit", {
				owner,
				repo,
				sha,
				prNumber: openPr.number,
			});
			return openPr.number;
		}

		return null;
	} catch (error) {
		logger.error(
			"Failed to find PR for commit",
			error instanceof Error ? error : new Error(String(error)),
		);
		return null;
	}
}

githubWebhook.post("/webhook", async (c) => {
	const eventType = c.req.header("x-github-event");
	const deliveryId = c.req.header("x-github-delivery");
	const signature = c.req.header("x-hub-signature-256");

	if (!eventType || !deliveryId || !signature) {
		return c.json({ error: "Missing required headers" }, 400);
	}

	const webhookSecret = process.env.GITHUB_WEBHOOK_SECRET?.trim();
	if (!webhookSecret) {
		logger.error("GitHub webhook secret is not configured");
		return c.json({ error: "Webhook is not configured" }, 503);
	}

	let signatureVerified = false;

	try {
		const body = await c.req.text();
		const webhooks = new Webhooks({ secret: webhookSecret });
		const isValid = await webhooks.verify(body, signature);
		if (!isValid) {
			logger.warn("Invalid webhook signature", { deliveryId, eventType });
			return c.json({ error: "Invalid signature" }, 400);
		}

		signatureVerified = true;
		const payload = JSON.parse(body);
		logger.debug("Webhook payload received", { deliveryId, eventType });

		// Check if we already processed this webhook (deduplication)
		const existingWebhook = await db.query.githubWebhook.findFirst({
			where: {
				deliveryId: {
					eq: deliveryId,
				},
			},
		});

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

		// For installation events, handle installation setup
		if (eventType === "installation" && payload.installation) {
			const installationPayload = payload as InstallationEvent;

			// Find user by the sender who performed the installation action
			// This works for both personal and organization installations
			userId = await findUserByGitHubAccount(installationPayload.sender.id);

			if (!userId) {
				logger.warn("Installation sender not found", {
					senderId: installationPayload.sender.id,
					senderLogin: installationPayload.sender.login,
					accountId: installationPayload.installation.account.id,
					accountLogin: installationPayload.installation.account.login,
					deliveryId,
					eventType,
				});
				return c.json({ error: "Installation sender not found" }, 404);
			}

			// Upsert installation record
			const installationId = await upsertGitHubInstallation(
				installationPayload,
				userId,
			);

			// Process all repositories in the installation
			if (
				installationPayload.repositories &&
				installationPayload.repositories.length > 0
			) {
				for (const repo of installationPayload.repositories) {
					const repoId = await upsertRepository(repo, userId, installationId);
					if (!repositoryId) {
						repositoryId = repoId;
					}
				}
			}
		}

		// For installation_repositories events, handle multiple repositories
		if (eventType === "installation_repositories" && payload.installation) {
			const instPayload = payload as InstallationRepositoriesEvent;
			// Find user by the sender who performed the installation action
			// This works for both personal and organization installations
			userId = await findUserByGitHubAccount(instPayload.sender.id);

			if (!userId) {
				logger.warn(
					"Installation sender not found or not associated with user",
					{
						senderId: instPayload.sender.id,
						senderLogin: instPayload.sender.login,
						accountId: instPayload.installation.account.id,
						accountLogin: instPayload.installation.account.login,
						deliveryId,
						eventType,
					},
				);
				return c.json({ error: "Installation sender not found" }, 404);
			}

			// Upsert installation record
			const installationId = await upsertGitHubInstallation(
				instPayload,
				userId,
			);

			// Process added repositories
			if (
				instPayload.repositories_added &&
				instPayload.repositories_added.length > 0
			) {
				for (const repo of instPayload.repositories_added) {
					const repoId = await upsertRepository(repo, userId, installationId);
					if (!repositoryId) {
						repositoryId = repoId; // Use the first repository for webhook storage
					}
				}
			}

			// Process removed repositories (mark as removed)
			if (
				instPayload.repositories_removed &&
				instPayload.repositories_removed.length > 0
			) {
				for (const repo of instPayload.repositories_removed) {
					try {
						const existingRepo = await db.query.repository.findFirst({
							where: {
								githubId: {
									eq: repo.id,
								},
							},
						});

						if (existingRepo) {
							await db
								.update(tables.repository)
								.set({
									status: RepositoryStatus.REMOVED,
									lastSyncAt: new Date(),
									githubInstallationId: null,
								})
								.where(eq(tables.repository.id, existingRepo.id));

							if (!repositoryId) {
								repositoryId = existingRepo.id;
							}

							logger.info("Repository marked as removed", {
								repositoryId: repo.id,
								fullName: repo.full_name,
							});
						} else {
							logger.warn("Repository not found for removal", {
								repositoryId: repo.id,
								fullName: repo.full_name,
							});
						}
					} catch (error) {
						logger.error(
							"Failed to mark repository as removed",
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
			case "installation": {
				const installationPayload = payload as InstallationEvent;
				const action = installationPayload.action;

				logger.info("Processing installation event", {
					action,
					installationId: installationPayload.installation.id,
					account: installationPayload.installation.account.login,
					deliveryId,
				});

				// Installation and repositories were already handled above for "created" action
				if (action === "deleted") {
					// Mark all repositories as removed
					const installation = await db.query.githubInstallation.findFirst({
						where: {
							githubInstallationId: {
								eq: installationPayload.installation.id,
							},
							deleted: false,
						},
					});

					if (installation) {
						await db
							.update(tables.repository)
							.set({
								status: RepositoryStatus.REMOVED,
								lastSyncAt: new Date(),
								githubInstallationId: null,
							})
							.where(
								eq(tables.repository.githubInstallationId, installation.id),
							);

						// Soft-delete installation record
						await db
							.update(tables.githubInstallation)
							.set({ deleted: true })
							.where(eq(tables.githubInstallation.id, installation.id));

						logger.info(
							"Installation soft-deleted and repositories marked as removed",
							{
								installationId: installation.id,
								githubInstallationId: installationPayload.installation.id,
							},
						);
					}
				} else if (action === "suspend") {
					// Mark installation as suspended
					await db
						.update(tables.githubInstallation)
						.set({ suspendedAt: new Date() })
						.where(
							eq(
								tables.githubInstallation.githubInstallationId,
								installationPayload.installation.id,
							),
						);
				} else if (action === "unsuspend") {
					// Remove suspension
					await db
						.update(tables.githubInstallation)
						.set({ suspendedAt: null })
						.where(
							eq(
								tables.githubInstallation.githubInstallationId,
								installationPayload.installation.id,
							),
						);
				}
				break;
			}

			case "push": {
				const pushPayload = payload as PushEvent;
				logger.info("Processing push event", {
					repository: pushPayload.repository.full_name,
					ref: pushPayload.ref,
					commits: pushPayload.commits.length,
					deliveryId,
				});

				// Skip events with null SHA (branch/PR deletion)
				if (
					pushPayload.after === "0000000000000000000000000000000000000000" ||
					!pushPayload.after
				) {
					logger.info("Skipping push event for branch deletion", {
						repository: pushPayload.repository.full_name,
						ref: pushPayload.ref,
						deliveryId,
					});
					break;
				}

				// Sync files and deploy for all branch pushes
				// Only process push events to branches (not tags)
				if (pushPayload.ref.startsWith("refs/heads/")) {
					const repository = await db.query.repository.findFirst({
						where: {
							id: {
								eq: repositoryId,
							},
						},
					});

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

					const appToken = await getGitHubAppInstallationToken(repositoryId);
					const appOctokit = appToken
						? new Octokit({ auth: appToken })
						: octokit;

					// Extract branch name from ref (e.g., "refs/heads/main" -> "main")
					const branch = pushPayload.ref.replace("refs/heads/", "");

					// Find ALL active projects associated with this repository
					const projects = await db.query.project.findMany({
						where: {
							repositoryId: {
								eq: repositoryId,
							},
							status: {
								eq: ProjectStatus.ACTIVE,
							},
						},
					});

					if (projects.length === 0) {
						logger.warn("No active projects found for push event", {
							repositoryId,
							commitSha,
							branch,
						});
						break;
					}

					logger.info("Creating deployments for all projects", {
						repositoryId,
						commitSha,
						branch,
						projectCount: projects.length,
					});

					// Extract commit message from the head commit
					const commitMessage = pushPayload.head_commit?.message || null;

					// Check if this commit is part of an open PR
					const prNumber = await findPullRequestForCommit(
						octokit,
						owner,
						repo,
						commitSha,
					);

					// Create deployments for each project
					let statusCheckCreated = false;
					const projectDeployments: ProjectDeploymentInfo[] = [];

					for (const project of projects) {
						if (!project.deploymentUrl) {
							logger.warn("Project missing deployment URL, skipping", {
								projectId: project.id,
								projectName: project.name,
							});
							continue;
						}

						let deploymentId: string | undefined;

						try {
							// Create pending deployment for this project
							deploymentId = await createPendingDeployment(
								project.id,
								commitSha,
								branch,
								project.deploymentUrl,
								commitMessage,
								prNumber,
							);

							// Only create status check once for the first project
							if (!statusCheckCreated) {
								await createCommitStatus(
									octokit,
									owner,
									repo,
									commitSha,
									"pending",
									`Deploying ${projects.length} project${projects.length > 1 ? "s" : ""}...`,
								);
								statusCheckCreated = true;
							}

							// Collect project deployment info for consolidated PR comment
							if (prNumber && deploymentId) {
								const customDomainSuffix =
									process.env.CUSTOM_DOMAIN || "ploy.localtest.me";
								const shortCommitSha = commitSha.substring(0, 7);
								const maxBranchLength = getMaxBranchLength(
									project.deploymentUrl,
								);
								const sanitizedBranch = sanitizeBranchForUrl(
									branch,
									maxBranchLength,
								);
								const branchPreviewUrl = `${project.deploymentUrl}---${sanitizedBranch}.${customDomainSuffix}`;
								const shaPreviewUrl = `${project.deploymentUrl}--${shortCommitSha}.${customDomainSuffix}`;
								const uiUrl = getUiUrl(logger);
								const deploymentPageUrl = `${uiUrl}/dashboard/${project.organizationId}/${project.id}/deployments/${deploymentId}`;

								projectDeployments.push({
									projectName: project.name,
									state: "pending",
									branchPreviewUrl,
									shaPreviewUrl,
									deploymentPageUrl,
									deploymentId,
								});
							}

							logger.info("Deployment created for project", {
								repositoryId,
								projectId: project.id,
								projectName: project.name,
								commitSha,
								deploymentId,
							});
						} catch (error) {
							logger.error(
								`Push event processing failed for project ${project.name} (${project.id})`,
								error instanceof Error ? error : new Error(String(error)),
							);

							// Ensure deployment is marked as failure
							if (deploymentId) {
								try {
									await db
										.update(tables.deployment)
										.set({
											status: DeploymentStatus.FAILURE,
											errorMessage:
												error instanceof Error ? error.message : String(error),
											completedAt: new Date(),
										})
										.where(eq(tables.deployment.id, deploymentId));

									logger.info("Deployment marked as failure", {
										deploymentId,
										projectId: project.id,
										repositoryId,
									});
								} catch (dbError) {
									logger.error(
										"Failed to mark deployment as failure",
										dbError instanceof Error
											? dbError
											: new Error(String(dbError)),
									);
								}
							}
						}
					}

					// Create consolidated PR comment after all deployments are created
					if (prNumber && projectDeployments.length > 0) {
						await createOrUpdateConsolidatedPrComment(
							appOctokit,
							owner,
							repo,
							prNumber,
							repositoryId,
							branch,
							commitSha,
							projectDeployments,
						);
					}

					// Diff detected ploy.yaml files against existing projects so the
					// dashboard can surface new ones as "pending" without auto-deploying.
					if (branch === repository.defaultBranch) {
						try {
							const scan = await scanRepositoryForPloyProjects(
								appOctokit,
								owner,
								repo,
								commitSha,
							);

							const allRepoProjects = await db.query.project.findMany({
								where: {
									repositoryId: { eq: repositoryId },
								},
							});
							const enabledByPath = new Set<string>();
							for (const project of allRepoProjects) {
								if (project.ployConfigPath) {
									enabledByPath.add(project.ployConfigPath);
								} else {
									// Legacy projects predate ployConfigPath; they implicitly
									// own the repo-root ploy.yaml. Don't surface it as new.
									enabledByPath.add("ploy.yaml");
								}
							}

							const existingPending =
								await db.query.repositoryPendingProject.findMany({
									where: {
										repositoryId: { eq: repositoryId },
									},
								});
							const pendingByPath = new Map(
								existingPending.map((row) => [row.ployConfigPath, row]),
							);

							for (const detected of scan.projects) {
								if (enabledByPath.has(detected.configPath)) {
									continue;
								}
								if (pendingByPath.has(detected.configPath)) {
									continue;
								}

								await db.insert(tables.repositoryPendingProject).values({
									repositoryId,
									ployConfigPath: detected.configPath,
									defaultName: detected.name,
								});

								logger.info("New ploy.yaml detected — pending project added", {
									repositoryId,
									ployConfigPath: detected.configPath,
									defaultName: detected.name,
								});
							}

							await db
								.update(tables.repository)
								.set({ ployWorkspacePath: scan.workspacePath })
								.where(eq(tables.repository.id, repositoryId));
						} catch (scanError) {
							logger.warn("Failed to scan repository on push", {
								repositoryId,
								error:
									scanError instanceof Error
										? scanError.message
										: String(scanError),
							});
						}
					}
				}
				break;
			}

			case "pull_request": {
				const prPayload = payload as PullRequestEvent;
				const action = prPayload.action;

				logger.info("Processing pull_request event", {
					action,
					repository: prPayload.repository.full_name,
					prNumber: prPayload.pull_request.number,
					deliveryId,
				});

				// Only handle opened, reopened, synchronize, and closed actions
				if (
					action !== "opened" &&
					action !== "reopened" &&
					action !== "synchronize" &&
					action !== "closed"
				) {
					logger.debug("Skipping pull_request event for action", { action });
					break;
				}

				// Find the repository
				const repository = await db.query.repository.findFirst({
					where: {
						id: {
							eq: repositoryId,
						},
					},
				});

				if (!repository) {
					logger.error("Repository not found for pull_request event", {
						repositoryId,
					});
					break;
				}

				const token = await getGitHubToken(repository.userId);
				if (!token) {
					logger.error("No GitHub token found for pull_request event", {
						userId: repository.userId,
						repositoryId,
					});
					break;
				}

				const octokit = new Octokit({ auth: token });
				const [owner, repo] = repository.fullName.split("/");
				const prNumber = prPayload.pull_request.number;
				const branch = prPayload.pull_request.head.ref;
				const commitSha = prPayload.pull_request.head.sha;

				const appToken = await getGitHubAppInstallationToken(repositoryId);
				const appOctokit = appToken ? new Octokit({ auth: appToken }) : octokit;

				// Find ALL active projects associated with this repository
				const projects = await db.query.project.findMany({
					where: {
						repositoryId: {
							eq: repositoryId,
						},
						status: {
							eq: ProjectStatus.ACTIVE,
						},
					},
				});

				if (projects.length === 0) {
					logger.debug("No active projects found for pull_request event", {
						repositoryId,
						prNumber,
						branch,
					});
					break;
				}

				// Handle PR closure - update all deployments for all projects
				if (action === "closed") {
					for (const project of projects) {
						await db
							.update(tables.deployment)
							.set({ prNumber: null })
							.where(
								and(
									eq(tables.deployment.projectId, project.id),
									eq(tables.deployment.branch, branch),
									eq(tables.deployment.prNumber, prNumber),
								),
							);

						logger.info("Cleared PR number from deployments on PR close", {
							repositoryId,
							projectId: project.id,
							prNumber,
							branch,
						});
					}
					break;
				}

				// Process PR comment updates for each project
				const projectDeployments: ProjectDeploymentInfo[] = [];

				for (const project of projects) {
					if (!project.deploymentUrl) {
						logger.warn("Project missing deployment URL, skipping", {
							projectId: project.id,
							projectName: project.name,
						});
						continue;
					}

					// Look for the most recent deployment for this branch and commit for this project
					const existingDeployment = await db.query.deployment.findFirst({
						where: {
							projectId: {
								eq: project.id,
							},
							branch: {
								eq: branch,
							},
							commitSha: {
								eq: commitSha,
							},
						},
						orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
					});

					if (existingDeployment) {
						// Update PR number if not set
						if (!existingDeployment.prNumber) {
							await db
								.update(tables.deployment)
								.set({ prNumber })
								.where(eq(tables.deployment.id, existingDeployment.id));

							logger.info("Updated deployment with PR number", {
								deploymentId: existingDeployment.id,
								projectId: project.id,
								prNumber,
							});
						}

						const customDomainSuffix =
							process.env.CUSTOM_DOMAIN || "ploy.localtest.me";
						const shortCommitSha = commitSha.substring(0, 7);
						const branchPreviewUrl = `${project.deploymentUrl}---${existingDeployment.sanitizedBranch}.${customDomainSuffix}`;
						const shaPreviewUrl = `${project.deploymentUrl}--${shortCommitSha}.${customDomainSuffix}`;
						const uiUrl = getUiUrl(logger);
						const deploymentPageUrl = `${uiUrl}/dashboard/${project.organizationId}/${project.id}/deployments/${existingDeployment.id}`;

						// Determine the state based on deployment status
						let state: "pending" | "success" | "failure";
						if (existingDeployment.status === DeploymentStatus.SUCCESS) {
							state = "success";
						} else if (existingDeployment.status === DeploymentStatus.FAILURE) {
							state = "failure";
						} else {
							state = "pending";
						}

						projectDeployments.push({
							projectName: project.name,
							state,
							branchPreviewUrl,
							shaPreviewUrl,
							deploymentPageUrl,
							deploymentId: existingDeployment.id,
						});

						logger.info("Found deployment for PR opened/reopened/synchronize", {
							repositoryId,
							projectId: project.id,
							prNumber,
							deploymentId: existingDeployment.id,
							branch,
							commitSha,
							state,
						});
					} else {
						logger.debug(
							"No existing deployment found for PR opened/reopened/synchronize event",
							{
								repositoryId,
								projectId: project.id,
								prNumber,
								branch,
								commitSha,
							},
						);
					}
				}

				// Create consolidated PR comment after collecting all deployments
				if (projectDeployments.length > 0) {
					await createOrUpdateConsolidatedPrComment(
						appOctokit,
						owner,
						repo,
						prNumber,
						repositoryId,
						branch,
						commitSha,
						projectDeployments,
					);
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
		if (signatureVerified && deliveryId && signature) {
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
