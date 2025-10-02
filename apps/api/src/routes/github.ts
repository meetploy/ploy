import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { Octokit } from "@octokit/rest";
import { z } from "zod";

import { DEPLOYMENT_QUEUE, publishToQueue } from "@doku/cache";
import { db, eq, and, tables } from "@doku/db";
import { logger } from "@doku/logger";

import type { ServerTypes } from "@/vars.js";

export const github = new OpenAPIHono<ServerTypes>();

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

github.get("/repositories", async (c) => {
	const user = c.get("user");
	const search = c.req.query("search") || "";
	const per_page = Math.min(parseInt(c.req.query("per_page") || "30", 10), 100);
	const page = parseInt(c.req.query("page") || "1", 10);
	const source = c.req.query("source") || "github";

	try {
		if (source === "database") {
			const connectedRepos = await db.query.repository.findMany({
				where: {
					userId: user!.id,
				},
				orderBy: (repository, { desc }) => [desc(repository.updatedAt)],
			});

			const filteredRepos = search
				? connectedRepos.filter(
						(repo) =>
							repo.fullName.toLowerCase().includes(search.toLowerCase()) ||
							repo.description?.toLowerCase().includes(search.toLowerCase()),
					)
				: connectedRepos;

			return c.json({
				repositories: filteredRepos.map((repo) => ({
					id: repo.githubId,
					name: repo.name,
					full_name: repo.fullName,
					description: repo.description,
					private: repo.private,
					html_url: repo.url,
					default_branch: repo.defaultBranch,
					language: repo.language,
					stargazers_count: repo.stargazersCount,
					forks_count: repo.forksCount,
					updated_at: repo.updatedAt.toISOString(),
					pushed_at: repo.pushedAt?.toISOString() || null,
					connected: true,
				})),
				total: filteredRepos.length,
				page,
				per_page,
			});
		}

		const token = await getGitHubToken(user!.id);
		if (!token) {
			return c.json({ error: "GitHub account not connected" }, 401);
		}

		const octokit = new Octokit({ auth: token });

		// Get user's repositories
		const { data: repos } = await octokit.rest.repos.listForAuthenticatedUser({
			visibility: "all",
			sort: "updated",
			direction: "desc",
			per_page,
			page,
		});

		// Filter by search if provided
		const filteredRepos = search
			? repos.filter((repo) =>
					repo.full_name.toLowerCase().includes(search.toLowerCase()),
				)
			: repos;

		// Get existing connected repositories
		const connectedRepos = await db
			.select()
			.from(tables.repository)
			.where(eq(tables.repository.userId, user!.id));

		const connectedGithubIds = new Set(
			connectedRepos.map((repo) => repo.githubId),
		);

		return c.json({
			repositories: filteredRepos.map((repo) => ({
				id: repo.id,
				name: repo.name,
				full_name: repo.full_name,
				description: repo.description,
				private: repo.private,
				html_url: repo.html_url,
				default_branch: repo.default_branch,
				language: repo.language,
				stargazers_count: repo.stargazers_count,
				forks_count: repo.forks_count,
				updated_at: repo.updated_at,
				pushed_at: repo.pushed_at,
				connected: connectedGithubIds.has(repo.id),
			})),
			total: filteredRepos.length,
			page,
			per_page,
		});
	} catch (error) {
		logger.error(
			"Failed to fetch GitHub repositories",
			error instanceof Error ? error : new Error(String(error)),
		);
		return c.json({ error: "Failed to fetch repositories" }, 500);
	}
});

const createRepoSchema = z.object({
	name: z.string().min(1),
	description: z.string().optional(),
	private: z.boolean().default(false),
});

const createGithubRepository = createRoute({
	method: "post",
	path: "/repositories",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createRepoSchema,
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({
						id: z.string(),
						createdAt: z.string(),
						updatedAt: z.string(),
						githubId: z.number(),
						name: z.string(),
						fullName: z.string(),
						description: z.string().nullable(),
						private: z.boolean(),
						defaultBranch: z.string(),
						language: z.string().nullable(),
						stargazersCount: z.number(),
						forksCount: z.number(),
						openIssuesCount: z.number(),
						url: z.string(),
						cloneUrl: z.string(),
						sshUrl: z.string(),
						pushedAt: z.string().nullable(),
						userId: z.string(),
						status: z.enum(["active", "archived", "removed"]),
						syncEnabled: z.boolean(),
						lastSyncAt: z.string().nullable(),
						github_url: z.string(),
						install_app_url: z.string(),
					}),
				},
			},
			description: "Repository created successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		500: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
						details: z.any().optional(),
					}),
				},
			},
			description: "Failed to create repository.",
		},
	},
});

github.openapi(createGithubRepository, async (c) => {
	const user = c.get("user");
	const validatedData = c.req.valid("json");

	try {
		const token = await getGitHubToken(user!.id);

		if (!token) {
			return c.json({ error: "GitHub account not connected" }, 401);
		}

		const octokit = new Octokit({ auth: token });

		// Create the repository on GitHub
		const { data: repo } = await octokit.rest.repos.createForAuthenticatedUser({
			name: validatedData.name,
			description: validatedData.description,
			private: validatedData.private,
			auto_init: true,
		});

		// Install the GitHub app on the new repository
		const githubAppName = process.env.GITHUB_APP_NAME || "doku-test";

		// Create initial .mdx file
		const initialContent = `---
title: Welcome
description: Welcome to the documentation
---

# ${repo.name}

Welcome to your ${repo.name} documentation!

This is automatically generated documentation for your repository. You can edit this file and add more .mdx files to build comprehensive documentation.

## Getting Started

Start by editing this file or adding new .mdx files to your repository. Your documentation will be automatically synced with Doku whenever you push changes.
`;

		try {
			await octokit.rest.repos.createOrUpdateFileContents({
				owner: repo.owner.login,
				repo: repo.name,
				path: "index.mdx",
				message: "Add initial documentation",
				content: Buffer.from(initialContent).toString("base64"),
			});
		} catch (fileError) {
			// Non-critical error if we can't create the initial file
			logger.warn("Failed to create initial .mdx file", {
				repository: repo.full_name,
				error: fileError,
			});
		}

		// Store repository in our database
		const repositoryData = {
			githubId: repo.id,
			name: repo.name,
			fullName: repo.full_name,
			description: repo.description,
			private: repo.private,
			defaultBranch: repo.default_branch,
			language: repo.language,
			stargazersCount: repo.stargazers_count,
			forksCount: repo.forks_count,
			openIssuesCount: repo.open_issues_count,
			url: repo.html_url,
			cloneUrl: repo.clone_url,
			sshUrl: repo.ssh_url,
			pushedAt: repo.pushed_at ? new Date(repo.pushed_at) : null,
			userId: user!.id,
			lastSyncAt: new Date(),
		};

		const [newRepo] = await db
			.insert(tables.repository)
			.values(repositoryData)
			.returning();

		// Trigger initial deployment
		try {
			const { data: commits } = await octokit.rest.repos.listCommits({
				owner: repo.owner.login,
				repo: repo.name,
				per_page: 1,
			});

			if (commits.length > 0) {
				const commitSha = commits[0].sha;

				// Create pending deployment
				const [deployment] = await db
					.insert(tables.deployment)
					.values({
						repositoryId: newRepo.id,
						commitSha,
						status: "pending",
						startedAt: new Date(),
					})
					.returning();

				await publishToQueue(DEPLOYMENT_QUEUE, {
					repositoryId: newRepo.id,
					commitSha,
					deploymentId: deployment.id,
				});

				logger.info("Initial deployment triggered", {
					repositoryId: newRepo.id,
					commitSha,
					deploymentId: deployment.id,
				});
			}
		} catch (deployError) {
			logger.warn("Failed to trigger initial deployment", {
				repository: repo.full_name,
				error: deployError,
			});
		}

		return c.json(
			{
				...newRepo,
				createdAt: newRepo.createdAt.toISOString(),
				updatedAt: newRepo.updatedAt.toISOString(),
				pushedAt: newRepo.pushedAt?.toISOString() || null,
				lastSyncAt: newRepo.lastSyncAt?.toISOString() || null,
				github_url: repo.html_url,
				install_app_url: `https://github.com/apps/${githubAppName}/installations/new?target_id=${repo.id}`,
			},
			201,
		);
	} catch (error) {
		if (error instanceof z.ZodError) {
			return c.json(
				{ error: "Invalid request data", details: error.errors },
				500,
			);
		}

		logger.error(
			"Failed to create GitHub repository",
			error instanceof Error ? error : new Error(String(error)),
		);

		// Extract GitHub API error details
		const errorMessage =
			error instanceof Error ? error.message : "Failed to create repository";

		return c.json(
			{
				error: errorMessage,
				details: error,
			},
			500,
		);
	}
});

// Temporary debug endpoint to check token scopes
github.get("/debug/scopes", async (c) => {
	const user = c.get("user");

	try {
		const token = await getGitHubToken(user!.id);

		if (!token) {
			return c.json({ error: "No GitHub token found" }, 404);
		}

		const octokit = new Octokit({ auth: token });

		// Make a request to check token scopes
		const response = await octokit.request("GET /user");

		// Get scopes from response headers
		const scopes = response.headers["x-oauth-scopes"] || "none";

		return c.json({
			userId: user!.id,
			scopes: scopes,
			tokenPrefix: token.substring(0, 10) + "...",
		});
	} catch (error) {
		return c.json(
			{
				error: error instanceof Error ? error.message : "Unknown error",
				details: error,
			},
			500,
		);
	}
});

github.post("/repositories/:id/connect", async (c) => {
	const _user = c.get("user");
	const githubId = parseInt(c.req.param("id"), 10);

	try {
		// Check if repository is already connected
		const existingRepos = await db
			.select()
			.from(tables.repository)
			.where(eq(tables.repository.githubId, githubId));

		if (existingRepos.length > 0) {
			return c.json({ error: "Repository already connected" }, 409);
		}

		// Return success - the actual connection will happen via GitHub App installation
		// and webhook events when the user installs the app
		return c.json({
			message: "Repository ready for connection",
			github_id: githubId,
			next_step: "install_github_app",
		});
	} catch (error) {
		logger.error(
			"Failed to connect repository",
			error instanceof Error ? error : new Error(String(error)),
		);
		return c.json({ error: "Failed to connect repository" }, 500);
	}
});
