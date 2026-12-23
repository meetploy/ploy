import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { assertOrganizationMember } from "@/middleware/organization-role.js";
import { getGitHubInstallationForStatus } from "@/services/github-installation.js";
import { scanRepositoryForPloyProjects } from "@/services/repo-scan.js";
import {
	getGitHubRepositoryAccess,
	assertPloyGitEnabled,
	findAuthorizedRepository,
	getAuthorizedRepository,
} from "@/services/repository-access.js";
import {
	repositorySchema,
	serializeRepository,
} from "@/utils/repository-dto.js";

import {
	db,
	eq,
	and,
	desc,
	getGitHubConnectionStatus,
	ProjectStatus,
	RepositoryProvider,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	buildPloyPushCommands,
	DEFAULT_REMOTE_URL_TTL_SECONDS,
	MAX_REMOTE_URL_TTL_SECONDS,
} from "@meetploy/shared";
import { getSourceProvider, SourceAuthError } from "@meetploy/source";

import type { ServerTypes } from "@/vars.js";
import type { RepositoryStatus } from "@meetploy/db";

export const repositories = new OpenAPIHono<ServerTypes>();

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
			repositories: repositories.map(serializeRepository),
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
		const repository = await findAuthorizedRepository(user.id, repositoryId);

		if (!repository) {
			return c.json({ error: "Repository not found" }, 404);
		}

		return c.json({ repository: serializeRepository(repository) }, 200);
	} catch (error) {
		logger.error(
			"Failed to get repository",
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
		const existingRepository = await findAuthorizedRepository(
			user.id,
			repositoryId,
		);

		if (!existingRepository) {
			return c.json({ error: "Repository not found" }, 404);
		}

		if (existingRepository.organizationId) {
			await assertOrganizationMember(
				user.id,
				existingRepository.organizationId,
			);
		}

		// A GitHub repository row is shared by every organization that deploys
		// it, and whoever connected it last owns the row. The default branch
		// decides what each of those organizations treats as production, so the
		// caller must be able to change every one of them.
		const dependentProjects = await db.query.project.findMany({
			where: {
				repositoryId: { eq: existingRepository.id },
				status: { ne: ProjectStatus.DELETED },
			},
			columns: { organizationId: true },
		});
		for (const organizationId of new Set(
			dependentProjects.map((project) => project.organizationId),
		)) {
			await assertOrganizationMember(user.id, organizationId);
		}

		const [updatedRepository] = await db
			.update(tables.repository)
			.set({ defaultBranch })
			.where(eq(tables.repository.id, existingRepository.id))
			.returning();

		await getSourceProvider(updatedRepository, { userId: user.id })
			.setDefaultBranch(defaultBranch)
			.catch((error: unknown) => {
				logger.warn("Could not update the hosted default branch", {
					repositoryId: updatedRepository.id,
					error: error instanceof Error ? error.message : String(error),
				});
			});

		return c.json({ repository: serializeRepository(updatedRepository) }, 200);
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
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
						provider: z.enum(["github", "ploy"]),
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
		const repository = await findAuthorizedRepository(user.id, repositoryId);

		if (!repository) {
			return c.json({ error: "Repository not found" }, 404);
		}

		if (repository.provider === RepositoryProvider.PLOY) {
			return c.json(
				{
					repositoryId: repository.id,
					provider: "ploy" as const,
					hasInstallation: true,
					installationActive: true,
					installation: null,
					accountStatus: "connected" as const,
				},
				200,
			);
		}

		const installation =
			(await getGitHubInstallationForStatus(repository)) ?? undefined;

		const hasInstallation = !!installation;
		const installationActive =
			hasInstallation && !installation?.suspendedAt && !installation?.deleted;

		const accountStatus = await getGitHubConnectionStatus(repository.userId);

		return c.json(
			{
				repositoryId: repository.id,
				provider: "github" as const,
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
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "The GitHub account is not connected.",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "GitHub did not allow access to the repository.",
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
		const repository = await findAuthorizedRepository(user.id, repositoryId);

		if (!repository) {
			return c.json({ error: "Repository not found" }, 404);
		}

		if (repository.provider === RepositoryProvider.GITHUB) {
			await getGitHubRepositoryAccess(user.id, repository.githubId);
		}

		const provider = getSourceProvider(repository, { userId: user.id });
		const ref = repository.defaultBranch;

		if (
			repository.provider === RepositoryProvider.PLOY &&
			!(await provider.getHeadCommit(ref))
		) {
			return c.json({ workspacePath: null, projects: [], invalid: [] }, 200);
		}

		let scan;
		try {
			scan = await scanRepositoryForPloyProjects(
				provider.getFileReader(),
				repository.name,
				ref,
			);
		} catch (error) {
			if (error instanceof SourceAuthError) {
				return c.json({ error: "GitHub access not configured" }, 500);
			}
			throw error;
		}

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
		if (error instanceof HTTPException) {
			throw error;
		}
		logger.error(
			"Failed to scan repository for ploy.yaml files",
			error instanceof Error ? error : new Error(String(error)),
		);
		return c.json({ error: "Internal server error" }, 500);
	}
});

const remoteUrlRoute = createRoute({
	method: "post",
	path: "/{repositoryId}/remote-url",
	request: {
		params: z.object({
			repositoryId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						permissions: z
							.union([
								z.tuple([z.literal("read")]),
								z.tuple([z.literal("read"), z.literal("write")]),
							])
							.optional(),
						ttlSeconds: z
							.number()
							.int()
							.min(60)
							.max(MAX_REMOTE_URL_TTL_SECONDS)
							.optional(),
					}),
				},
			},
			required: false,
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						remoteUrl: z.string(),
						expiresAt: z.string(),
						permissions: z.array(z.enum(["read", "write"])),
						instructions: z.object({
							addRemote: z.string(),
							setUrl: z.string(),
							push: z.string(),
						}),
					}),
				},
			},
			description:
				"A git remote URL with an embedded short-lived credential. It is minted on every call and never stored.",
		},
		400: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "The repository is not a Ploy Git repository.",
		},
		403: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Viewers cannot mint push credentials.",
		},
		404: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Repository not found.",
		},
		503: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Ploy Git is not enabled.",
		},
	},
});

repositories.openapi(remoteUrlRoute, async (c) => {
	const user = c.get("user")!;
	const { repositoryId } = c.req.valid("param");
	const body = c.req.valid("json") as
		| {
				permissions?: ["read"] | ["read", "write"];
				ttlSeconds?: number;
		  }
		| undefined;

	assertPloyGitEnabled();
	const repository = await getAuthorizedRepository(user.id, repositoryId);
	if (
		repository.provider !== RepositoryProvider.PLOY ||
		!repository.organizationId
	) {
		throw new HTTPException(400, {
			message: "Push URLs are only available for Ploy Git repositories",
		});
	}

	const permissions: ("read" | "write")[] = body?.permissions ?? [
		"read",
		"write",
	];
	if (permissions.includes("write")) {
		await assertOrganizationMember(user.id, repository.organizationId);
	}
	const ttlSeconds = body?.ttlSeconds ?? DEFAULT_REMOTE_URL_TTL_SECONDS;
	const remoteUrl = await getSourceProvider(
		repository,
	).getAuthenticatedCloneUrl({ permissions, ttlSeconds });

	logger.info("Minted Ploy Git remote URL", {
		repositoryId: repository.id,
		userId: user.id,
		permissions,
		ttlSeconds,
	});

	return c.json(
		{
			remoteUrl,
			expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
			permissions,
			instructions: buildPloyPushCommands(remoteUrl, repository.defaultBranch),
		},
		200,
	);
});
