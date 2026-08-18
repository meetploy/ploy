import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { Octokit } from "@octokit/rest";
import { z } from "zod";

import { getTemplateFiles, isValidTemplate } from "@/lib/templates.js";

import {
	and,
	db,
	eq,
	getGitHubToken,
	ProjectStatus,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { ServerTypes } from "@/vars.js";

export const github = new OpenAPIHono<ServerTypes>();

const githubRepositorySchema = z.object({
	id: z.number(),
	name: z.string(),
	full_name: z.string(),
	description: z.string().nullable(),
	private: z.boolean(),
	html_url: z.string(),
	default_branch: z.string(),
	language: z.string().nullable(),
	stargazers_count: z.number(),
	forks_count: z.number(),
	updated_at: z.string().nullable(),
	pushed_at: z.string().nullable(),
	connected: z.boolean(),
});

const listGithubRepositories = createRoute({
	method: "get",
	path: "/repositories",
	request: {
		query: z.object({
			search: z.string().optional(),
			per_page: z.string().optional(),
			page: z.string().optional(),
			source: z.enum(["github", "database"]).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						repositories: z.array(githubRepositorySchema),
						total: z.number(),
						page: z.number(),
						per_page: z.number(),
					}),
				},
			},
			description: "Repositories available to create projects from.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ error: z.string() }),
				},
			},
			description: "GitHub account is not connected.",
		},
		500: {
			content: {
				"application/json": {
					schema: z.object({ error: z.string() }),
				},
			},
			description: "Failed to fetch repositories.",
		},
	},
});

github.openapi(listGithubRepositories, async (c) => {
	const user = c.get("user");
	const query = c.req.valid("query");
	const search = query.search ?? "";
	const per_page = Math.min(parseInt(query.per_page ?? "30", 10), 100);
	const page = parseInt(query.page ?? "1", 10);
	const source = query.source ?? "github";

	try {
		if (source === "database") {
			const connectedRepos = await db.query.repository.findMany({
				where: {
					userId: user!.id,
				},
				orderBy: (repository, { desc }) => [desc(repository.updatedAt)],
				with: {
					projects: true,
				},
			});

			const filteredRepos = search
				? connectedRepos.filter(
						(repo) =>
							repo.fullName.toLowerCase().includes(search.toLowerCase()) ||
							repo.description?.toLowerCase().includes(search.toLowerCase()),
					)
				: connectedRepos;

			return c.json(
				{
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
						connected:
							repo.projects &&
							repo.projects.some((p) => p.status === ProjectStatus.ACTIVE),
					})),
					total: filteredRepos.length,
					page,
					per_page,
				},
				200,
			);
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

		// Get repositories that have active projects
		// Using a subquery to find repository IDs with active projects
		const activeProjectRepos = await db
			.selectDistinct({ githubId: tables.repository.githubId })
			.from(tables.repository)
			.innerJoin(
				tables.project,
				eq(tables.project.repositoryId, tables.repository.id),
			)
			.where(
				and(
					eq(tables.repository.userId, user!.id),
					eq(tables.project.status, ProjectStatus.ACTIVE),
				),
			);

		const connectedGithubIds = new Set(
			activeProjectRepos.map((repo) => repo.githubId),
		);

		return c.json(
			{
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
			},
			200,
		);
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
	template: z.enum(["nextjs", "worker"]).optional(),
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

		// Push template files if a template is specified
		if (validatedData.template && isValidTemplate(validatedData.template)) {
			try {
				const templateFiles = getTemplateFiles(validatedData.template);

				logger.info("Pushing template files to repository", {
					repository: repo.full_name,
					template: validatedData.template,
					fileCount: templateFiles.length,
				});

				// Get the default branch's latest commit SHA
				const { data: refData } = await octokit.rest.git.getRef({
					owner: repo.owner.login,
					repo: repo.name,
					ref: `heads/${repo.default_branch}`,
				});
				const latestCommitSha = refData.object.sha;

				// Get the tree SHA from the latest commit
				const { data: commitData } = await octokit.rest.git.getCommit({
					owner: repo.owner.login,
					repo: repo.name,
					commit_sha: latestCommitSha,
				});
				const baseTreeSha = commitData.tree.sha;

				// Create blobs for all template files
				const treeItems = await Promise.all(
					templateFiles.map(async (file) => {
						const { data: blob } = await octokit.rest.git.createBlob({
							owner: repo.owner.login,
							repo: repo.name,
							content: Buffer.from(file.content).toString("base64"),
							encoding: "base64",
						});
						return {
							path: file.path,
							mode: "100644" as const,
							type: "blob" as const,
							sha: blob.sha,
						};
					}),
				);

				// Create a new tree with all template files
				const { data: newTree } = await octokit.rest.git.createTree({
					owner: repo.owner.login,
					repo: repo.name,
					base_tree: baseTreeSha,
					tree: treeItems,
				});

				// Create a commit with all the files
				const { data: newCommit } = await octokit.rest.git.createCommit({
					owner: repo.owner.login,
					repo: repo.name,
					message: `Initialize ${validatedData.template} template`,
					tree: newTree.sha,
					parents: [latestCommitSha],
				});

				// Update the reference to point to the new commit
				await octokit.rest.git.updateRef({
					owner: repo.owner.login,
					repo: repo.name,
					ref: `heads/${repo.default_branch}`,
					sha: newCommit.sha,
				});

				logger.info("Template files pushed successfully", {
					repository: repo.full_name,
					template: validatedData.template,
					commitSha: newCommit.sha,
				});
			} catch (templateError) {
				logger.error("Failed to push template files", {
					repository: repo.full_name,
					template: validatedData.template,
					error: templateError,
				});
				// Continue - the repo was created, just without template files
			}
		} else {
			// No template specified - create initial .mdx file (legacy behavior)
			const initialContent = `---
title: Welcome
description: Welcome to ${repo.name}
---

# ${repo.name}

Welcome to your ${repo.name} project!

This is an automatically generated file for your repository. You can edit this file and add more .mdx files to build your project.

## Getting Started

Start by editing this file or adding new .mdx files to your repository. Your project will be automatically synced with Ploy whenever you push changes.
`;

			try {
				await octokit.rest.repos.createOrUpdateFileContents({
					owner: repo.owner.login,
					repo: repo.name,
					path: "index.mdx",
					message: "Add initial file",
					content: Buffer.from(initialContent).toString("base64"),
				});
			} catch (fileError) {
				// Non-critical error if we can't create the initial file
				logger.warn("Failed to create initial .mdx file", {
					repository: repo.full_name,
					error: fileError,
				});
			}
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
			.onConflictDoUpdate({
				target: tables.repository.githubId,
				set: repositoryData,
			})
			.returning();

		// Note: Deployment will be triggered when a project is created for this repository
		logger.info(
			"Repository created - deployment will be triggered when project is created",
			{
				repositoryId: newRepo.id,
				fullName: repo.full_name,
			},
		);

		return c.json(
			{
				...newRepo,
				createdAt: newRepo.createdAt.toISOString(),
				updatedAt: newRepo.updatedAt.toISOString(),
				pushedAt: newRepo.pushedAt?.toISOString() || null,
				lastSyncAt: newRepo.lastSyncAt?.toISOString() || null,
				github_url: repo.html_url,
			},
			201,
		);
	} catch (error) {
		if (error instanceof z.ZodError) {
			return c.json(
				{ error: "Invalid request data", details: error.issues },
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
