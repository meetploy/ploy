import { OpenAPIHono } from "@hono/zod-openapi";
import { Webhooks } from "@octokit/webhooks";

import { db, eq, tables } from "@doku/db";
import { logger } from "@doku/logger";

import type { ServerTypes } from "@/vars.js";
import type { PushEvent, RepositoryEvent } from "@octokit/webhooks-types";

const webhooks = new Webhooks({
	secret: process.env.GITHUB_WEBHOOK_SECRET || "your-webhook-secret",
});

export const githubWebhook = new OpenAPIHono<ServerTypes>();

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

async function upsertRepository(
	repoData: any,
	userId: string,
): Promise<string> {
	const repositoryData = {
		githubId: repoData.id,
		name: repoData.name,
		fullName: repoData.full_name,
		description: repoData.description,
		private: repoData.private,
		defaultBranch: repoData.default_branch,
		language: repoData.language,
		stargazersCount: repoData.stargazers_count,
		forksCount: repoData.forks_count,
		openIssuesCount: repoData.open_issues_count,
		url: repoData.html_url,
		cloneUrl: repoData.clone_url,
		sshUrl: repoData.ssh_url,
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

async function syncRepositoryFiles(
	repositoryId: string,
	commits?: any[],
): Promise<void> {
	// TODO: Implement file synchronization logic
	// This would fetch .mdx files from the repository and store them in repository_file table
	logger.info("File sync requested", {
		repositoryId,
		commitCount: commits?.length || 0,
	});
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
					await syncRepositoryFiles(repositoryId, pushPayload.commits);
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

				// Handle repository installations/uninstallations
				if (payload.repositories_added) {
					for (const repo of payload.repositories_added) {
						// Find user by installation or other means
						// For now, we'll skip this as we need the installation -> user mapping
						logger.info("Repository added to installation", {
							repository: repo.full_name,
						});
					}
				}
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
