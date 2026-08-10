import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { Octokit } from "@octokit/rest";
import { z } from "zod";

import { scanRepositoryForPloyProjects } from "@/services/repo-scan.js";

import {
	db,
	eq,
	and,
	desc,
	getGitHubAppInstallationToken,
	getGitHubConnectionStatus,
	getGitHubToken,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { ServerTypes } from "@/vars.js";
import type { RepositoryStatus } from "@meetploy/db";

export const repositories = new OpenAPIHono<ServerTypes>();

const repositorySchema = z.object({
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
});

const getRepository = createRoute({
	method: "get",
	path: "/{repositoryId}",
	request: {
		params: z.object({
			repositoryId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						repository: repositorySchema,
					}),
				},
			},
			description: "Repository retrieved successfully.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
					}),
				},
			},
			description: "Repository not found.",
		},
		500: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
					}),
				},
			},
			description: "Internal server error.",
		},
	},
});

repositories.get("/", async (c) => {
	const user = c.get("user")!;
	const limitStr = c.req.query("limit") ?? "50";
	const offsetStr = c.req.query("offset") ?? "0";
	const status = c.req.query("status") as RepositoryStatus | undefined;

	const limit = Math.min(parseInt(limitStr, 10), 100);
	const offset = parseInt(offsetStr, 10);

	try {
		const whereCondition = status
			? and(
					eq(tables.repository.userId, user.id),
					eq(tables.repository.status, status),
				)
			: eq(tables.repository.userId, user.id);

		const [repositories, countResult] = await Promise.all([
			db
				.select()
				.from(tables.repository)
				.where(whereCondition)
				.orderBy(desc(tables.repository.createdAt))
				.limit(limit)
				.offset(offset),
			db.select().from(tables.repository).where(whereCondition),
		]);

		return c.json({
			repositories: repositories.map((repo) => ({
				...repo,
				createdAt: repo.createdAt.toISOString(),
				updatedAt: repo.updatedAt.toISOString(),
				pushedAt: repo.pushedAt?.toISOString() ?? null,
				lastSyncAt: repo.lastSyncAt?.toISOString() ?? null,
			})),
			total: countResult.length,
			limit,
			offset,
		});
	} catch (error) {
		logger.error(
			"Failed to list repositories",
			error instanceof Error ? error : new Error(String(error)),
		);
		return c.json({ error: "Internal server error" }, 500);
	}
});

repositories.openapi(getRepository, async (c) => {
	const user = c.get("user")!;
	const { repositoryId } = c.req.valid("param");

	try {
		const [repository] = await db
			.select()
			.from(tables.repository)
			.where(
				and(
					eq(tables.repository.id, repositoryId),
					eq(tables.repository.userId, user.id),
				),
			)
			.limit(1);

		if (!repository) {
			return c.json({ error: "Repository not found" }, 404);
		}

		return c.json(
			{
				repository: {
					...repository,
					createdAt: repository.createdAt.toISOString(),
					updatedAt: repository.updatedAt.toISOString(),
					pushedAt: repository.pushedAt?.toISOString() ?? null,
					lastSyncAt: repository.lastSyncAt?.toISOString() ?? null,
				},
			},
			200,
		);
	} catch (error) {
		logger.error(
			"Failed to get repository",
			error instanceof Error ? error : new Error(String(error)),
		);
		return c.json({ error: "Internal server error" }, 500);
	}
});

repositories.patch("/:repositoryId", async (c) => {
	const user = c.get("user")!;
	const repositoryId = c.req.param("repositoryId");
	const updateData = await c.req.json();

	try {
		// Verify repository exists and belongs to user
		const [existingRepository] = await db
			.select()
			.from(tables.repository)
			.where(
				and(
					eq(tables.repository.id, repositoryId),
					eq(tables.repository.userId, user.id),
				),
			)
			.limit(1);

		if (!existingRepository) {
			return c.json({ error: "Repository not found" }, 404);
		}

		// Update repository
		const [updatedRepository] = await db
			.update(tables.repository)
			.set(updateData)
			.where(eq(tables.repository.id, repositoryId))
			.returning();

		return c.json({
			...updatedRepository,
			createdAt: updatedRepository.createdAt.toISOString(),
			updatedAt: updatedRepository.updatedAt.toISOString(),
			pushedAt: updatedRepository.pushedAt?.toISOString() ?? null,
			lastSyncAt: updatedRepository.lastSyncAt?.toISOString() ?? null,
		});
	} catch (error) {
		logger.error(
			"Failed to update repository",
			error instanceof Error ? error : new Error(String(error)),
		);
		return c.json({ error: "Internal server error" }, 500);
	}
});

const updateDefaultBranchRoute = createRoute({
	method: "patch",
	path: "/{repositoryId}/default-branch",
	request: {
		params: z.object({
			repositoryId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						defaultBranch: z.string(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						repository: repositorySchema,
					}),
				},
			},
			description: "Default branch updated successfully",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
					}),
				},
			},
			description: "Repository not found",
		},
		500: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
					}),
				},
			},
			description: "Internal server error",
		},
	},
});

repositories.openapi(updateDefaultBranchRoute, async (c) => {
	const user = c.get("user")!;
	const { repositoryId } = c.req.valid("param");
	const { defaultBranch } = c.req.valid("json");

	try {
		const [existingRepository] = await db
			.select()
			.from(tables.repository)
			.where(
				and(
					eq(tables.repository.id, repositoryId),
					eq(tables.repository.userId, user.id),
				),
			)
			.limit(1);

		if (!existingRepository) {
			return c.json({ error: "Repository not found" }, 404);
		}

		const [updatedRepository] = await db
			.update(tables.repository)
			.set({ defaultBranch })
			.where(eq(tables.repository.id, repositoryId))
			.returning();

		return c.json(
			{
				repository: {
					...updatedRepository,
					createdAt: updatedRepository.createdAt.toISOString(),
					updatedAt: updatedRepository.updatedAt.toISOString(),
					pushedAt: updatedRepository.pushedAt?.toISOString() ?? null,
					lastSyncAt: updatedRepository.lastSyncAt?.toISOString() ?? null,
				},
			},
			200,
		);
	} catch (error) {
		logger.error(
			"Failed to update default branch",
			error instanceof Error ? error : new Error(String(error)),
		);
		return c.json({ error: "Internal server error" }, 500);
	}
});

const getInstallationStatus = createRoute({
	method: "get",
	path: "/{repositoryId}/installation",
	request: {
		params: z.object({
			repositoryId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						repositoryId: z.string(),
						hasInstallation: z.boolean(),
						installationActive: z.boolean(),
						installation: z
							.object({
								id: z.string(),
								githubInstallationId: z.number().nullable(),
								suspended: z.boolean(),
								deleted: z.boolean(),
							})
							.nullable(),
						accountStatus: z.enum([
							"connected",
							"not_connected",
							"reconnect_required",
						]),
					}),
				},
			},
			description: "Installation status retrieved successfully.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
					}),
				},
			},
			description: "Repository ID is required.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
					}),
				},
			},
			description: "Repository not found.",
		},
		500: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
					}),
				},
			},
			description: "Internal server error.",
		},
	},
});

repositories.openapi(getInstallationStatus, async (c) => {
	const user = c.get("user")!;
	const { repositoryId } = c.req.valid("param");

	try {
		const [repository] = await db
			.select()
			.from(tables.repository)
			.where(
				and(
					eq(tables.repository.id, repositoryId),
					eq(tables.repository.userId, user.id),
				),
			)
			.limit(1);

		if (!repository) {
			return c.json({ error: "Repository not found" }, 404);
		}

		let installation: typeof tables.githubInstallation.$inferSelect | undefined;
		if (repository.githubInstallationId) {
			const result = await db
				.select()
				.from(tables.githubInstallation)
				.where(
					and(
						eq(tables.githubInstallation.id, repository.githubInstallationId),
						eq(tables.githubInstallation.deleted, false),
					),
				)
				.limit(1);
			installation = result[0];
		}

		const hasInstallation = !!repository.githubInstallationId && !!installation;
		const installationActive =
			hasInstallation && !installation?.suspendedAt && !installation?.deleted;

		const accountStatus = await getGitHubConnectionStatus(repository.userId);

		return c.json(
			{
				repositoryId: repository.id,
				hasInstallation,
				installationActive,
				installation: installation
					? {
							id: installation.id,
							githubInstallationId: installation.githubInstallationId,
							suspended: !!installation.suspendedAt,
							deleted: !!installation.deleted,
						}
					: null,
				accountStatus,
			},
			200,
		);
	} catch (error) {
		logger.error(
			"Failed to get installation status",
			error instanceof Error ? error : new Error(String(error)),
		);
		return c.json({ error: "Internal server error" }, 500);
	}
});

const detectedProjectSchema = z.object({
	configPath: z.string(),
	dir: z.string(),
	name: z.string(),
	kind: z.enum(["nextjs", "static", "dynamic", "worker"]).nullable(),
	enabled: z.boolean(),
	pendingId: z.string().nullable(),
});

const getDetectedProjects = createRoute({
	method: "get",
	path: "/{repositoryId}/detected-projects",
	request: {
		params: z.object({
			repositoryId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						workspacePath: z.string().nullable(),
						projects: z.array(detectedProjectSchema),
						invalid: z.array(
							z.object({
								path: z.string(),
								reason: z.string(),
							}),
						),
					}),
				},
			},
			description:
				"Returns ploy.yaml files detected in the repo with their resolved name and whether they are already enabled or pending.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({ error: z.string() }),
				},
			},
			description: "Repository not found.",
		},
		500: {
			content: {
				"application/json": {
					schema: z.object({ error: z.string() }),
				},
			},
			description: "Internal server error.",
		},
	},
});

repositories.openapi(getDetectedProjects, async (c) => {
	const user = c.get("user")!;
	const { repositoryId } = c.req.valid("param");

	try {
		const isGithubId = /^\d+$/.test(repositoryId);
		const [repository] = await db
			.select()
			.from(tables.repository)
			.where(
				and(
					isGithubId
						? eq(tables.repository.githubId, parseInt(repositoryId))
						: eq(tables.repository.id, repositoryId),
					eq(tables.repository.userId, user.id),
				),
			)
			.limit(1);

		if (!repository) {
			return c.json({ error: "Repository not found" }, 404);
		}

		const appToken = await getGitHubAppInstallationToken(repository.id);
		const userToken = appToken ? null : await getGitHubToken(user.id);
		const token = appToken ?? userToken;

		if (!token) {
			return c.json({ error: "GitHub access not configured" }, 500);
		}

		const octokit = new Octokit({ auth: token });
		const [owner, repo] = repository.fullName.split("/");
		const ref = repository.defaultBranch;

		const scan = await scanRepositoryForPloyProjects(octokit, owner, repo, ref);

		const allRepoProjects = await db.query.project.findMany({
			where: {
				repositoryId: { eq: repository.id },
			},
		});
		const enabledByPath = new Set<string>();
		for (const project of allRepoProjects) {
			if (project.ployConfigPath) {
				enabledByPath.add(project.ployConfigPath);
			} else {
				// Legacy projects (pre-multi-project) implicitly own the
				// repo-root ploy.yaml. Treat the root path as enabled so we
				// don't show duplicate detections.
				enabledByPath.add("ploy.yaml");
			}
		}

		const pending = await db.query.repositoryPendingProject.findMany({
			where: {
				repositoryId: { eq: repository.id },
				dismissed: false,
			},
		});
		const pendingByPath = new Map(
			pending.map((row) => [row.ployConfigPath, row.id]),
		);

		await db
			.update(tables.repository)
			.set({ ployWorkspacePath: scan.workspacePath })
			.where(eq(tables.repository.id, repository.id));

		return c.json(
			{
				workspacePath: scan.workspacePath,
				projects: scan.projects.map((p) => ({
					configPath: p.configPath,
					dir: p.dir,
					name: p.name,
					kind: p.config.kind ?? null,
					enabled: enabledByPath.has(p.configPath),
					pendingId: pendingByPath.get(p.configPath) ?? null,
				})),
				invalid: scan.invalid,
			},
			200,
		);
	} catch (error) {
		logger.error(
			"Failed to scan repository for ploy.yaml files",
			error instanceof Error ? error : new Error(String(error)),
		);
		return c.json({ error: "Internal server error" }, 500);
	}
});
