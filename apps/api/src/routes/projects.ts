import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { Octokit } from "@octokit/rest";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { PROJECT_LIMITS } from "@/constants.js";
import { getTimeThreshold } from "@/lib/time.js";
import {
	createPendingDeployment,
	generateProjectDeploymentUrl,
	generateUniqueProjectName,
} from "@/services/deployment.js";
import { isDevAiSandboxProject } from "@/utils/dev-ai-sandbox.js";

import {
	and,
	asc,
	db,
	DeploymentStatus,
	desc,
	eq,
	getGitHubToken,
	gte,
	inArray,
	OrganizationRole,
	OrganizationStatus,
	ProjectStatus,
	sql,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	getMaxBranchLength,
	normalizeLogMessage,
	sanitizeBranchForUrl,
} from "@meetploy/shared";
import { isSafePloyConfigPath } from "@meetploy/tools";

import type { ServerTypes } from "@/vars.js";
import type {
	ProjectKind,
	ProjectVisibility,
	BuildLogLevel,
	LiveLogLevel,
} from "@meetploy/db";

export const projects = new OpenAPIHono<ServerTypes>();

// Define schema directly with Zod instead of using createSelectSchema
const projectSchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	name: z.string(),
	organizationId: z.string(),
	repositoryId: z.string().nullable(),
	description: z.string().nullable(),
	visibility: z.enum(["public", "private"]),
	status: z.enum(["active", "inactive", "deleted"]),
	kind: z.enum(["static", "dynamic"]),
	deploymentUrl: z.string(),
	latestDeploymentId: z.string().nullable(),
	base: z.string().nullable(),
	monorepo: z.boolean(),
	baseDirectory: z.string().nullable(),
	installBase: z.string().nullable(),
	outputDirectory: z.string().nullable(),
	buildCommand: z.string().nullable(),
	buildCommandInInstallBase: z.boolean(),
	ai: z.boolean(),
	logLevel: z.enum(["trace", "debug", "info", "warn", "error"]).nullable(),
	ployYamlEnv: z.record(z.string(), z.string()).nullable(),
	ployConfigPath: z.string().nullable(),
});

const createProjectSchema = z.object({
	name: z.string().min(1).max(255),
	organizationId: z.string().min(1),
	repositoryId: z.string().min(1),
	description: z.string().optional(),
	visibility: z.enum(["public", "private"]).optional(),
	kind: z.enum(["static", "dynamic"]).optional(),
	/**
	 * Repo-relative POSIX path of the project's ploy.yaml (e.g.,
	 * "apps/api/ploy.yaml"). Set when the user picks a specific ploy.yaml
	 * from the multi-project detection UI; null/omitted falls back to the
	 * repo-root + base settings.
	 */
	ployConfigPath: z.string().optional(),
});

const updateProjectSchema = z.object({
	name: z.string().min(1).max(255).optional(),
	description: z.string().optional(),
	visibility: z.enum(["public", "private"]).optional(),
	deploymentUrl: z
		.string()
		.regex(
			/^[a-z0-9-]+$/,
			"Deployment URL must contain only lowercase letters, numbers, and hyphens",
		)
		.min(3)
		.max(63)
		.optional(),
});

const getProject = createRoute({
	method: "get",
	path: "/{id}",
	request: {
		params: z.object({
			id: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						project: projectSchema.openapi({}),
					}),
				},
			},
			description: "Project retrieved successfully.",
		},
	},
});

const updateProject = createRoute({
	method: "patch",
	path: "/{id}",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: updateProjectSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
						project: projectSchema.openapi({}),
					}),
				},
			},
			description: "Project settings updated successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Project not found.",
		},
	},
});

projects.openapi(getProject, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs.map((uo) => uo.organization!.id);

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: id,
			},
			organizationId: {
				in: orgIds,
			},
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	return c.json({
		project,
	});
});

projects.openapi(updateProject, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const { name, description, visibility, deploymentUrl } = c.req.valid("json");

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs.map((uo) => uo.organization!.id);

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: id,
			},
			organizationId: {
				in: orgIds,
			},
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	const updateData: any = {};

	if (name !== undefined) {
		updateData.name = name;
	}

	if (description !== undefined) {
		updateData.description = description;
	}

	if (visibility !== undefined) {
		updateData.visibility = visibility;
	}

	if (deploymentUrl !== undefined) {
		// Check if deployment URL is already taken by another project
		const existingProject = await db.query.project.findFirst({
			where: {
				deploymentUrl: {
					eq: deploymentUrl,
				},
				id: {
					ne: id,
				},
			},
		});

		if (existingProject) {
			throw new HTTPException(409, {
				message: "This deployment URL is already taken by another project",
			});
		}

		updateData.deploymentUrl = deploymentUrl;
	}

	// Use a transaction to ensure atomicity of project and deployment updates
	const updatedProject = await db.transaction(async (tx) => {
		// Update the project first
		const [project] = await tx
			.update(tables.project)
			.set(updateData)
			.where(eq(tables.project.id, id))
			.returning();

		// If deployment URL changed, update all deployment URLs
		if (deploymentUrl !== undefined) {
			const deployments = await tx.query.deployment.findMany({
				where: {
					projectId: {
						eq: id,
					},
				},
			});

			// Update each deployment URL with the new base name + commit SHA
			for (const dep of deployments) {
				const shortCommitSha = dep.commitSha.substring(0, 7);
				const newDeploymentUrl = `${deploymentUrl}--${shortCommitSha}`;

				await tx
					.update(tables.deployment)
					.set({ url: newDeploymentUrl })
					.where(eq(tables.deployment.id, dep.id));
			}

			logger.info("Updated deployment URLs for project", {
				projectId: id,
				newDeploymentUrl: deploymentUrl,
				deploymentsUpdated: deployments.length,
			});
		}

		return project;
	});

	return c.json({
		message: "Project settings updated successfully",
		project: updatedProject,
	});
});

const moveProjectSchema = z.object({
	organizationId: z.string().min(1),
});

const moveProject = createRoute({
	method: "patch",
	path: "/{id}/move",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: moveProjectSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
						project: projectSchema.openapi({}),
					}),
				},
			},
			description:
				"Project moved to the target organization successfully. Org-scoped bindings (databases, queues, workflows, caches, file storage) are not moved: they are created fresh in the target organization on next use, and existing data remains in the source organization.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "No access to the target organization.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Project not found.",
		},
	},
});

projects.openapi(moveProject, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const { organizationId } = c.req.valid("json");

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs.map((uo) => uo.organization!.id);

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: id,
			},
			organizationId: {
				in: orgIds,
			},
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	if (organizationId === project.organizationId) {
		throw new HTTPException(400, {
			message: "Project is already in this organization",
		});
	}

	const canManageOrg = (role: OrganizationRole) =>
		role === OrganizationRole.OWNER || role === OrganizationRole.ADMIN;

	// The user must be an owner or admin of the project's current organization
	const sourceMembership = userOrgs.find(
		(uo) => uo.organization?.id === project.organizationId,
	);

	if (!sourceMembership || !canManageOrg(sourceMembership.role)) {
		throw new HTTPException(403, {
			message:
				"You must be an owner or admin of this organization to move the project",
		});
	}

	// The user must be an owner or admin of the active target organization
	const targetMembership = userOrgs.find(
		(uo) => uo.organization?.id === organizationId,
	);

	if (
		!targetMembership ||
		targetMembership.organization?.status === OrganizationStatus.DELETED
	) {
		throw new HTTPException(403, {
			message: "You do not have access to the target organization",
		});
	}

	if (!canManageOrg(targetMembership.role)) {
		throw new HTTPException(403, {
			message:
				"You must be an owner or admin of the target organization to move the project",
		});
	}

	const [updatedProject] = await db
		.update(tables.project)
		.set({ organizationId })
		.where(eq(tables.project.id, id))
		.returning();

	logger.info("Moved project to a new organization", {
		projectId: id,
		fromOrganizationId: project.organizationId,
		toOrganizationId: organizationId,
	});

	return c.json({
		message: "Project moved successfully",
		project: updatedProject,
	});
});

const updateProjectBaseDirectories = createRoute({
	method: "patch",
	path: "/{id}/base-directories",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						baseDirectory: z.string().optional(),
						installBase: z.string().optional(),
						outputDirectory: z.string().optional(),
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
						message: z.string(),
						project: projectSchema.openapi({}),
					}),
				},
			},
			description: "Base directories updated successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Project not found.",
		},
	},
});

projects.openapi(updateProjectBaseDirectories, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const { baseDirectory, installBase, outputDirectory } = c.req.valid("json");

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs.map((uo) => uo.organization!.id);

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: id,
			},
			organizationId: {
				in: orgIds,
			},
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	const updateData: any = {};

	if (baseDirectory !== undefined) {
		updateData.baseDirectory = baseDirectory || null;
	}

	if (installBase !== undefined) {
		updateData.installBase = installBase || null;
	}

	if (outputDirectory !== undefined) {
		updateData.outputDirectory = outputDirectory || null;
	}

	const [updatedProject] = await db
		.update(tables.project)
		.set(updateData)
		.where(eq(tables.project.id, id))
		.returning();

	return c.json({
		message: "Base directories updated successfully",
		project: updatedProject,
	});
});

const updateProjectBuildCommand = createRoute({
	method: "patch",
	path: "/{id}/build-command",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						buildCommand: z.string().optional(),
						buildCommandInInstallBase: z.boolean().optional(),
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
						message: z.string(),
						project: projectSchema.openapi({}),
					}),
				},
			},
			description: "Build command updated successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Project not found.",
		},
	},
});

const updateProjectKind = createRoute({
	method: "patch",
	path: "/{id}/kind",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						kind: z.enum(["static", "dynamic"]),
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
						message: z.string(),
						project: projectSchema.openapi({}),
					}),
				},
			},
			description: "Project kind updated successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Project not found.",
		},
	},
});

projects.openapi(updateProjectBuildCommand, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const { buildCommand, buildCommandInInstallBase } = c.req.valid("json");

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs.map((uo) => uo.organization!.id);

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: id,
			},
			organizationId: {
				in: orgIds,
			},
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	const updateData: any = {};

	if (buildCommand !== undefined) {
		updateData.buildCommand = buildCommand || null;
	}

	if (buildCommandInInstallBase !== undefined) {
		updateData.buildCommandInInstallBase = buildCommandInInstallBase;
	}

	const [updatedProject] = await db
		.update(tables.project)
		.set(updateData)
		.where(eq(tables.project.id, id))
		.returning();

	return c.json({
		message: "Build command updated successfully",
		project: updatedProject,
	});
});

projects.openapi(updateProjectKind, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const { kind } = c.req.valid("json");

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs.map((uo) => uo.organization!.id);

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: id,
			},
			organizationId: {
				in: orgIds,
			},
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	const [updatedProject] = await db
		.update(tables.project)
		.set({ kind: kind as ProjectKind })
		.where(eq(tables.project.id, id))
		.returning();

	return c.json({
		message: "Project kind updated successfully",
		project: updatedProject,
	});
});

const createProject = createRoute({
	method: "post",
	path: "/",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createProjectSchema,
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({
						project: projectSchema.openapi({}),
					}),
				},
			},
			description: "Project created successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "You do not have access to this organization or repository.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Repository not found.",
		},
	},
});

projects.openapi(createProject, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const body = c.req.valid("json");
	const {
		name: bodyName,
		organizationId,
		repositoryId,
		description,
		visibility = "public",
		kind = "static",
		ployConfigPath,
	} = body;
	let name = bodyName;

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: {
				eq: user.id,
			},
			organizationId: {
				eq: organizationId,
			},
		},
		with: {
			organization: true,
		},
	});

	if (
		!userOrganization ||
		userOrganization.organization?.status === OrganizationStatus.DELETED
	) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	if (ployConfigPath !== undefined && !isSafePloyConfigPath(ployConfigPath)) {
		throw new HTTPException(400, {
			message:
				"ployConfigPath must be a repo-relative path ending in 'ploy.yaml' (no '..' or absolute paths)",
		});
	}

	// `repositoryId` may be either our internal short id (non-numeric, used by
	// the cloud detected-projects flow) or the GitHub numeric repo id (used by
	// the legacy connect flow). Try the internal id first, then fall back to
	// looking up by GitHub id.
	let repository = await db.query.repository.findFirst({
		where: {
			id: {
				eq: repositoryId,
			},
			userId: {
				eq: user.id,
			},
		},
	});

	if (!repository) {
		const githubIdNumeric = Number.parseInt(repositoryId, 10);
		if (Number.isFinite(githubIdNumeric)) {
			repository = await db.query.repository.findFirst({
				where: {
					githubId: {
						eq: githubIdNumeric,
					},
					userId: {
						eq: user.id,
					},
				},
			});
		}
	}

	if (!repository) {
		// If repository doesn't exist in our system, fetch it from GitHub and create it
		const token = await getGitHubToken(user.id);
		if (!token) {
			throw new HTTPException(401, {
				message: "GitHub account not connected",
			});
		}

		const octokit = new Octokit({ auth: token });

		try {
			// Fetch repository details from GitHub by paginating through all repos
			let githubRepo = null;
			let page = 1;
			const perPage = 100;

			while (!githubRepo) {
				const { data: repos } =
					await octokit.rest.repos.listForAuthenticatedUser({
						visibility: "all",
						per_page: perPage,
						page,
					});

				if (repos.length === 0) {
					// No more repos to fetch
					break;
				}

				githubRepo = repos.find((r) => r.id === parseInt(repositoryId, 10));

				if (!githubRepo && repos.length < perPage) {
					// We've fetched all repos and didn't find it
					break;
				}

				page++;
			}

			if (!githubRepo) {
				throw new HTTPException(404, {
					message: "Repository not found in your GitHub account",
				});
			}

			// Create the repository in our system
			const repositoryData = {
				githubId: githubRepo.id,
				name: githubRepo.name,
				fullName: githubRepo.full_name,
				description: githubRepo.description,
				private: githubRepo.private,
				defaultBranch: githubRepo.default_branch,
				language: githubRepo.language,
				stargazersCount: githubRepo.stargazers_count,
				forksCount: githubRepo.forks_count,
				openIssuesCount: githubRepo.open_issues_count,
				url: githubRepo.html_url,
				cloneUrl: githubRepo.clone_url,
				sshUrl: githubRepo.ssh_url,
				pushedAt: githubRepo.pushed_at ? new Date(githubRepo.pushed_at) : null,
				userId: user.id,
				lastSyncAt: new Date(),
			};

			const [newRepo] = await db
				.insert(tables.repository)
				.values(repositoryData)
				.onConflictDoUpdate({
					target: tables.repository.githubId,
					set: {
						...repositoryData,
						updatedAt: new Date(),
					},
				})
				.returning();

			repository = newRepo;

			logger.info("Repository created in database", {
				repositoryId: repository.id,
				githubId: githubRepo.id,
				fullName: githubRepo.full_name,
			});
		} catch (error) {
			logger.error(
				"Failed to fetch or create repository",
				error instanceof Error ? error : new Error(String(error)),
			);
			throw new HTTPException(500, {
				message: "Failed to fetch repository from GitHub",
			});
		}
	}

	// Check project limits based on plan
	const existingProjects = await db.query.project.findMany({
		where: {
			organizationId: {
				eq: organizationId,
			},
			status: {
				ne: ProjectStatus.DELETED,
			},
		},
	});

	const projectCount = existingProjects.filter(
		(project) => !isDevAiSandboxProject(project),
	).length;
	const plan = userOrganization.organization?.plan || "free";
	const projectLimit = PROJECT_LIMITS[plan];

	if (projectCount >= projectLimit) {
		throw new HTTPException(403, {
			message: `You have reached the limit of ${projectLimit} projects for the ${plan} plan`,
		});
	}

	// Idempotency: if a non-deleted project already exists for this
	// repository + ployConfigPath, return it instead of creating a duplicate.
	// Concurrent retries from the multi-project picker are safe.
	if (ployConfigPath) {
		const existing = await db.query.project.findFirst({
			where: {
				repositoryId: { eq: repository.id },
				ployConfigPath: { eq: ployConfigPath },
				status: { ne: ProjectStatus.DELETED },
			},
		});
		if (existing) {
			await db
				.delete(tables.repositoryPendingProject)
				.where(
					and(
						eq(tables.repositoryPendingProject.repositoryId, repository.id),
						eq(tables.repositoryPendingProject.ployConfigPath, ployConfigPath),
					),
				);
			return c.json({ project: existing }, 201);
		}
	}

	// Generate deployment URL from repository name, appending the app
	// directory for monorepo projects (e.g. "llmchat-docs") to match the
	// inferred project name
	const appDirName = ployConfigPath?.split("/").at(-2);
	const deploymentUrl = await generateProjectDeploymentUrl(
		appDirName ? `${repository.name}-${appDirName}` : repository.name,
	);

	// Generate unique project name if there's a conflict
	name = await generateUniqueProjectName(name, organizationId);

	const [newProject] = await db
		.insert(tables.project)
		.values({
			name,
			organizationId,
			repositoryId: repository.id, // Use our internal repository ID
			description: description || null,
			visibility: visibility as ProjectVisibility,
			kind: kind as ProjectKind,
			deploymentUrl,
			ployConfigPath: ployConfigPath ?? null,
		})
		.returning();

	if (ployConfigPath) {
		await db
			.delete(tables.repositoryPendingProject)
			.where(
				and(
					eq(tables.repositoryPendingProject.repositoryId, repository.id),
					eq(tables.repositoryPendingProject.ployConfigPath, ployConfigPath),
				),
			);
	}

	// Trigger initial deployment
	try {
		const token = await getGitHubToken(user.id);
		if (!token) {
			logger.warn("No GitHub token found for initial deployment", {
				userId: user.id,
				repositoryId: repository.id,
			});
		} else {
			const octokit = new Octokit({ auth: token });
			const [owner, repo] = repository.fullName.split("/");

			const { data: commits } = await octokit.rest.repos.listCommits({
				owner,
				repo,
				per_page: 1,
			});

			if (commits.length > 0) {
				const commitSha = commits[0].sha;
				const commitMessage = commits[0].commit.message;

				// Create pending deployment
				const deploymentId = await createPendingDeployment(
					newProject.id,
					commitSha,
					repository.defaultBranch,
					deploymentUrl,
					commitMessage,
				);

				logger.info("Initial deployment created for project", {
					projectId: newProject.id,
					repositoryId: repository.id,
					commitSha,
					deploymentId,
				});
			}
		}
	} catch (deployError) {
		logger.warn("Failed to trigger initial deployment for project", {
			projectId: newProject.id,
			repositoryId: repository.id,
			error: deployError,
		});
	}

	return c.json(
		{
			project: newProject,
		},
		201,
	);
});

const deleteProject = createRoute({
	method: "delete",
	path: "/{id}",
	request: {
		params: z.object({
			id: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Project deleted successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Project not found.",
		},
	},
});

projects.openapi(deleteProject, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs.map((uo) => uo.organization!.id);

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: id,
			},
			organizationId: {
				in: orgIds,
			},
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	// Soft delete: the builder picks up deleted projects, removes their
	// deployment files from storage, then hard-deletes the row.
	await db
		.update(tables.project)
		.set({ status: ProjectStatus.DELETED })
		.where(eq(tables.project.id, id));

	return c.json({
		message: "Project deleted successfully",
	});
});

// Deploy endpoint - trigger a deployment from a git ref
const deployProjectSchema = z.object({
	ref: z
		.string()
		.min(1)
		.describe(
			"Git reference: commit SHA (full or short), branch name, tag name, or GitHub URL",
		),
});

const deployProjectResponseSchema = z.object({
	success: z.boolean(),
	deployment: z.object({
		id: z.string(),
		commitSha: z.string(),
		branch: z.string(),
		commitMessage: z.string().nullable(),
		status: z.string(),
		url: z.string(),
	}),
	resolvedFrom: z.object({
		inputRef: z.string(),
		refType: z.enum(["sha", "branch", "tag", "url"]),
	}),
	isNewDeployment: z.boolean(),
});

const deployProject = createRoute({
	method: "post",
	path: "/{id}/deploy",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: deployProjectSchema,
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: deployProjectResponseSchema,
				},
			},
			description: "Deployment created successfully.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Invalid ref or ref not found.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Project not found.",
		},
	},
});

interface ResolvedRef {
	sha: string;
	branch: string;
	message: string | null;
	refType: "sha" | "branch" | "tag" | "url";
}

async function resolveRefToCommit(
	octokit: Octokit,
	owner: string,
	repo: string,
	ref: string,
): Promise<ResolvedRef> {
	// Check if GitHub URL - extract ref from URL
	const urlPatterns = [
		// https://github.com/owner/repo/commit/sha
		/github\.com\/[^/]+\/[^/]+\/commit\/([a-f0-9]+)/i,
		// https://github.com/owner/repo/tree/branch
		/github\.com\/[^/]+\/[^/]+\/tree\/(.+?)(?:\/|$)/i,
		// https://github.com/owner/repo/releases/tag/tagname
		/github\.com\/[^/]+\/[^/]+\/releases\/tag\/(.+?)(?:\/|$)/i,
	];

	for (let i = 0; i < urlPatterns.length; i++) {
		const match = ref.match(urlPatterns[i]);
		if (match) {
			const extractedRef = match[1];
			if (i === 0) {
				// Commit URL - resolve the SHA
				const result = await resolveRefToCommit(
					octokit,
					owner,
					repo,
					extractedRef,
				);
				return { ...result, refType: "url" };
			} else if (i === 1) {
				// Tree URL (branch) - resolve branch
				try {
					const { data: branchData } = await octokit.rest.repos.getBranch({
						owner,
						repo,
						branch: extractedRef,
					});
					return {
						sha: branchData.commit.sha,
						branch: extractedRef,
						message: branchData.commit.commit.message,
						refType: "url",
					};
				} catch {
					// May be a tag, try that next
					const { data: tagRef } = await octokit.rest.git.getRef({
						owner,
						repo,
						ref: `tags/${extractedRef}`,
					});
					const sha =
						tagRef.object.type === "tag"
							? (
									await octokit.rest.git.getTag({
										owner,
										repo,
										tag_sha: tagRef.object.sha,
									})
								).data.object.sha
							: tagRef.object.sha;
					const { data: commit } = await octokit.rest.repos.getCommit({
						owner,
						repo,
						ref: sha,
					});
					return {
						sha,
						branch: extractedRef,
						message: commit.commit.message,
						refType: "url",
					};
				}
			} else {
				// Tag URL - resolve tag
				const { data: tagRef } = await octokit.rest.git.getRef({
					owner,
					repo,
					ref: `tags/${extractedRef}`,
				});
				const sha =
					tagRef.object.type === "tag"
						? (
								await octokit.rest.git.getTag({
									owner,
									repo,
									tag_sha: tagRef.object.sha,
								})
							).data.object.sha
						: tagRef.object.sha;
				const { data: commit } = await octokit.rest.repos.getCommit({
					owner,
					repo,
					ref: sha,
				});
				return {
					sha,
					branch: extractedRef,
					message: commit.commit.message,
					refType: "url",
				};
			}
		}
	}

	// Check if full SHA (40 hex chars)
	if (/^[a-f0-9]{40}$/i.test(ref)) {
		const { data: commit } = await octokit.rest.repos.getCommit({
			owner,
			repo,
			ref,
		});
		return {
			sha: ref,
			branch: "manual",
			message: commit.commit.message,
			refType: "sha",
		};
	}

	// Check if short SHA (7-12 hex chars)
	if (/^[a-f0-9]{7,12}$/i.test(ref)) {
		try {
			const { data: commit } = await octokit.rest.repos.getCommit({
				owner,
				repo,
				ref,
			});
			return {
				sha: commit.sha,
				branch: "manual",
				message: commit.commit.message,
				refType: "sha",
			};
		} catch {
			// Not a valid SHA, continue to branch/tag resolution
		}
	}

	// Try as branch first
	try {
		const { data: branchData } = await octokit.rest.repos.getBranch({
			owner,
			repo,
			branch: ref,
		});
		return {
			sha: branchData.commit.sha,
			branch: ref,
			message: branchData.commit.commit.message,
			refType: "branch",
		};
	} catch {
		// Not a branch, try as tag
	}

	// Try as tag
	try {
		const { data: tagRef } = await octokit.rest.git.getRef({
			owner,
			repo,
			ref: `tags/${ref}`,
		});
		// Tags can be lightweight (pointing directly to commit) or annotated (pointing to tag object)
		const sha =
			tagRef.object.type === "tag"
				? (
						await octokit.rest.git.getTag({
							owner,
							repo,
							tag_sha: tagRef.object.sha,
						})
					).data.object.sha
				: tagRef.object.sha;
		const { data: commit } = await octokit.rest.repos.getCommit({
			owner,
			repo,
			ref: sha,
		});
		return {
			sha,
			branch: ref,
			message: commit.commit.message,
			refType: "tag",
		};
	} catch {
		// Not a tag either
	}

	throw new Error(
		`Could not resolve ref "${ref}". Make sure it's a valid commit SHA, branch name, tag name, or GitHub URL.`,
	);
}

projects.openapi(deployProject, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const { ref } = c.req.valid("json");

	// Get user's organizations
	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs.map((uo) => uo.organization!.id);

	// Get project with repository
	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: id,
			},
			organizationId: {
				in: orgIds,
			},
		},
		with: {
			repository: true,
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	if (!project.repository) {
		throw new HTTPException(400, {
			message: "Project has no connected repository",
		});
	}

	// Get GitHub token
	const token = await getGitHubToken(user.id);
	if (!token) {
		throw new HTTPException(401, {
			message: "GitHub account not connected",
		});
	}

	const octokit = new Octokit({ auth: token });
	const [owner, repo] = project.repository.fullName.split("/");

	// Resolve ref to commit
	let resolvedRef: ResolvedRef;
	try {
		resolvedRef = await resolveRefToCommit(octokit, owner, repo, ref);
	} catch (error) {
		throw new HTTPException(400, {
			message: error instanceof Error ? error.message : "Failed to resolve ref",
		});
	}

	// Check if a deployment already exists for this commit+branch
	const existingDeployment = await db.query.deployment.findFirst({
		where: {
			projectId: { eq: project.id },
			commitSha: { eq: resolvedRef.sha },
			branch: { eq: resolvedRef.branch },
		},
		orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
	});

	let deployment;
	let isNewDeployment = true;

	if (existingDeployment) {
		const inProgressStatuses = [
			DeploymentStatus.PENDING,
			DeploymentStatus.SYNCING,
			DeploymentStatus.BUILDING,
			DeploymentStatus.UPLOADING,
		];

		if (inProgressStatuses.includes(existingDeployment.status)) {
			// Deployment is still in progress - return existing
			deployment = existingDeployment;
			isNewDeployment = false;

			logger.info("Returning existing in-progress deployment", {
				projectId: project.id,
				deploymentId: existingDeployment.id,
				status: existingDeployment.status,
				inputRef: ref,
			});
		} else {
			// Deployment completed (success, failure, timeout) - create new one for rebuild
			const shortCommitSha = resolvedRef.sha.substring(0, 7);
			const deploymentUrl = `${project.deploymentUrl}--${shortCommitSha}`;
			const maxBranchLength = getMaxBranchLength(project.deploymentUrl);
			const sanitizedBranch = sanitizeBranchForUrl(
				resolvedRef.branch,
				maxBranchLength,
			);

			const [newDeployment] = await db
				.insert(tables.deployment)
				.values({
					projectId: project.id,
					commitSha: resolvedRef.sha,
					commitMessage: resolvedRef.message,
					branch: resolvedRef.branch,
					sanitizedBranch,
					status: DeploymentStatus.PENDING,
					url: deploymentUrl,
					startedAt: new Date(),
				})
				.returning();

			deployment = newDeployment;

			logger.info("Created new deployment for rebuild", {
				projectId: project.id,
				deploymentId: deployment.id,
				previousDeploymentId: existingDeployment.id,
				previousStatus: existingDeployment.status,
				inputRef: ref,
				resolvedSha: resolvedRef.sha,
			});
		}
	} else {
		// No existing deployment - create new one
		const deploymentId = await createPendingDeployment(
			project.id,
			resolvedRef.sha,
			resolvedRef.branch,
			project.deploymentUrl,
			resolvedRef.message,
		);

		deployment = await db.query.deployment.findFirst({
			where: {
				id: { eq: deploymentId },
			},
		});

		if (!deployment) {
			throw new HTTPException(500, {
				message: "Failed to create deployment",
			});
		}

		logger.info("Manual deployment created", {
			projectId: project.id,
			deploymentId,
			inputRef: ref,
			resolvedSha: resolvedRef.sha,
			refType: resolvedRef.refType,
		});
	}

	return c.json(
		{
			success: true,
			deployment: {
				id: deployment.id,
				commitSha: deployment.commitSha,
				branch: deployment.branch,
				commitMessage: deployment.commitMessage,
				status: deployment.status,
				url: deployment.url,
			},
			resolvedFrom: {
				inputRef: ref,
				refType: resolvedRef.refType,
			},
			isNewDeployment,
		},
		201,
	);
});

const httpLogDataSchema = z.object({
	method: z.string(),
	path: z.string(),
	statusCode: z.number().nullable(),
	wallTime: z.number().nullable(),
	cpuTime: z.number().nullable().optional(),
	headers: z.record(z.string(), z.string()).optional(),
	clientIp: z.string().nullable().optional(),
	url: z.string().optional(),
	outcome: z.string().nullable().optional(),
	responseContentType: z.string().nullable().optional(),
	origin: z.string().nullable().optional(),
	requestSize: z.number().nullable().optional(),
	responseSize: z.number().nullable().optional(),
});

const unifiedLogMessageSchema = z.object({
	message: z.string().optional(),
	payload: z.unknown().optional(),
	http: httpLogDataSchema.optional(),
});

const liveLogSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	requestUrl: z.string(),
	level: z.enum(["log", "warn", "error", "info", "debug", "trace"]),
	message: unifiedLogMessageSchema,
	timestamp: z.string(),
	deploymentId: z.string(),
	traceId: z.string().nullable().optional(),
	metadata: z.unknown().nullable().optional(),
});

const requestLogSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	timestamp: z.string(),
	deploymentId: z.string(),
	level: z.enum(["log", "warn", "error", "info", "debug", "trace"]),
	message: unifiedLogMessageSchema,
	traceId: z.string().nullable().optional(),
});

const buildLogSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	level: z.enum(["info", "error", "warning"]),
	message: unifiedLogMessageSchema,
	command: z.string().nullable(),
	deploymentId: z.string(),
});

const getProjectLiveLogsRoute = createRoute({
	method: "get",
	path: "/{id}/live-logs",
	request: {
		params: z.object({
			id: z.string(),
		}),
		query: z.object({
			limit: z.string().optional(),
			timeRange: z
				.enum([
					"30s",
					"1m",
					"2m",
					"5m",
					"30m",
					"1h",
					"4h",
					"12h",
					"24h",
					"7d",
					"30d",
				])
				.optional(),
			deploymentId: z.string().optional(),
			level: z
				.enum(["log", "warn", "error", "info", "debug", "trace"])
				.optional(),
			traceId: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						logs: z.array(liveLogSchema),
						total: z.number(),
						limit: z.number(),
					}),
				},
			},
			description: "Live runtime logs for project",
		},
	},
});

const getProjectRequestLogsRoute = createRoute({
	method: "get",
	path: "/{id}/request-logs",
	request: {
		params: z.object({
			id: z.string(),
		}),
		query: z.object({
			limit: z.string().optional(),
			timeRange: z
				.enum([
					"30s",
					"1m",
					"2m",
					"5m",
					"30m",
					"1h",
					"4h",
					"12h",
					"24h",
					"7d",
					"30d",
				])
				.optional(),
			deploymentId: z.string().optional(),
			traceId: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						logs: z.array(requestLogSchema),
						total: z.number(),
						limit: z.number(),
					}),
				},
			},
			description: "HTTP request logs for project",
		},
	},
});

const getProjectBuildLogsRoute = createRoute({
	method: "get",
	path: "/{id}/build-logs",
	request: {
		params: z.object({
			id: z.string(),
		}),
		query: z.object({
			limit: z.string().optional(),
			deploymentId: z.string().optional(),
			level: z.enum(["info", "error", "warning"]).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						logs: z.array(buildLogSchema),
						total: z.number(),
						limit: z.number(),
					}),
				},
			},
			description: "Build logs for project",
		},
	},
});

projects.openapi(getProjectLiveLogsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id: projectId } = c.req.param();
	const {
		limit: limitStr,
		timeRange,
		deploymentId: filterDeploymentId,
		level: filterLevel,
		traceId: filterTraceId,
	} = c.req.valid("query");

	const limit = Math.min(parseInt(limitStr || "100", 10), 1000);

	const userOrgs = await db.query.userOrganization.findMany({
		where: { userId: { eq: user.id } },
		with: { organization: true },
	});

	const orgIds = userOrgs.map((uo) => uo.organization!.id);

	const project = await db.query.project.findFirst({
		where: { id: { eq: projectId }, organizationId: { in: orgIds } },
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, { message: "Project not found" });
	}

	let targetDeploymentId = filterDeploymentId;
	if (!targetDeploymentId && project.latestDeploymentId) {
		targetDeploymentId = project.latestDeploymentId;
	}

	const projectDeployments = await db.query.deployment.findMany({
		where: { projectId: { eq: projectId } },
		columns: { id: true },
	});

	const deploymentIds = projectDeployments.map((d) => d.id);

	if (deploymentIds.length === 0) {
		return c.json({ logs: [], total: 0, limit });
	}

	const timeThreshold = timeRange ? getTimeThreshold(timeRange) : null;

	const conditions = [];
	if (targetDeploymentId) {
		conditions.push(eq(tables.liveLog.deploymentId, targetDeploymentId));
	} else {
		conditions.push(inArray(tables.liveLog.deploymentId, deploymentIds));
	}
	if (timeThreshold) {
		conditions.push(gte(tables.liveLog.timestamp, timeThreshold));
	}
	if (filterLevel) {
		conditions.push(eq(tables.liveLog.level, filterLevel as LiveLogLevel));
	}
	if (filterTraceId) {
		conditions.push(eq(tables.liveLog.traceId, filterTraceId));
	}

	const logs = await db
		.select()
		.from(tables.liveLog)
		.where(and(...conditions))
		.orderBy(
			timeRange
				? asc(tables.liveLog.timestamp)
				: desc(tables.liveLog.timestamp),
		)
		.limit(limit);

	const [countResult] = await db
		.select({ count: sql<number>`count(*)` })
		.from(tables.liveLog)
		.where(and(...conditions));

	const orderedLogs = timeRange ? logs : logs.reverse();

	return c.json({
		logs: orderedLogs.map((log) => ({
			id: log.id,
			createdAt: log.createdAt.toISOString(),
			requestUrl: log.requestUrl,
			level: log.level,
			message: normalizeLogMessage(log.message),
			timestamp: log.timestamp.toISOString(),
			deploymentId: log.deploymentId,
			traceId: log.traceId,
			metadata: log.metadata,
		})),
		total: Number(countResult?.count || 0),
		limit,
	});
});

projects.openapi(getProjectRequestLogsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id: projectId } = c.req.param();
	const {
		limit: limitStr,
		timeRange,
		deploymentId: filterDeploymentId,
		traceId: filterTraceId,
	} = c.req.valid("query");

	const limit = Math.min(parseInt(limitStr || "100", 10), 1000);

	const userOrgs = await db.query.userOrganization.findMany({
		where: { userId: { eq: user.id } },
		with: { organization: true },
	});

	const orgIds = userOrgs.map((uo) => uo.organization!.id);

	const project = await db.query.project.findFirst({
		where: { id: { eq: projectId }, organizationId: { in: orgIds } },
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, { message: "Project not found" });
	}

	let targetDeploymentId = filterDeploymentId;
	if (!targetDeploymentId && project.latestDeploymentId) {
		targetDeploymentId = project.latestDeploymentId;
	}

	const projectDeployments = await db.query.deployment.findMany({
		where: { projectId: { eq: projectId } },
		columns: { id: true },
	});

	const deploymentIds = projectDeployments.map((d) => d.id);

	if (deploymentIds.length === 0) {
		return c.json({ logs: [], total: 0, limit });
	}

	const timeThreshold = timeRange ? getTimeThreshold(timeRange) : null;

	const conditions = [];
	if (targetDeploymentId) {
		conditions.push(eq(tables.requestLog.deploymentId, targetDeploymentId));
	} else {
		conditions.push(inArray(tables.requestLog.deploymentId, deploymentIds));
	}
	if (timeThreshold) {
		conditions.push(gte(tables.requestLog.timestamp, timeThreshold));
	}
	if (filterTraceId) {
		conditions.push(eq(tables.requestLog.traceId, filterTraceId));
	}

	const logs = await db
		.select()
		.from(tables.requestLog)
		.where(and(...conditions))
		.orderBy(
			timeRange
				? asc(tables.requestLog.timestamp)
				: desc(tables.requestLog.timestamp),
		)
		.limit(limit);

	const [countResult] = await db
		.select({ count: sql<number>`count(*)` })
		.from(tables.requestLog)
		.where(and(...conditions));

	const orderedLogs = timeRange ? logs : logs.reverse();

	return c.json({
		logs: orderedLogs.map((log) => ({
			id: log.id,
			createdAt: log.createdAt.toISOString(),
			timestamp: log.timestamp.toISOString(),
			deploymentId: log.deploymentId,
			level: "log" as const,
			message: {
				http: {
					method: log.method,
					path: log.path,
					url: log.url,
					statusCode: log.statusCode,
					clientIp: log.clientIp,
					wallTime: log.wallTime,
					cpuTime: log.cpuTime,
					outcome: log.outcome,
					responseContentType: log.responseContentType,
					origin: log.origin,
					requestSize: log.requestSize,
					responseSize: log.responseSize,
				},
			},
			traceId: log.traceId,
		})),
		total: Number(countResult?.count || 0),
		limit,
	});
});

projects.openapi(getProjectBuildLogsRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id: projectId } = c.req.param();
	const {
		limit: limitStr,
		deploymentId: filterDeploymentId,
		level: filterLevel,
	} = c.req.valid("query");

	const limit = Math.min(parseInt(limitStr || "100", 10), 1000);

	const userOrgs = await db.query.userOrganization.findMany({
		where: { userId: { eq: user.id } },
		with: { organization: true },
	});

	const orgIds = userOrgs.map((uo) => uo.organization!.id);

	const project = await db.query.project.findFirst({
		where: { id: { eq: projectId }, organizationId: { in: orgIds } },
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, { message: "Project not found" });
	}

	let targetDeploymentId = filterDeploymentId;
	if (!targetDeploymentId && project.latestDeploymentId) {
		targetDeploymentId = project.latestDeploymentId;
	}

	const projectDeployments = await db.query.deployment.findMany({
		where: { projectId: { eq: projectId } },
		columns: { id: true },
	});

	const deploymentIds = projectDeployments.map((d) => d.id);

	if (deploymentIds.length === 0) {
		return c.json({ logs: [], total: 0, limit });
	}

	const conditions = [];
	if (targetDeploymentId) {
		conditions.push(eq(tables.buildLog.deploymentId, targetDeploymentId));
	} else {
		conditions.push(inArray(tables.buildLog.deploymentId, deploymentIds));
	}
	if (filterLevel) {
		conditions.push(eq(tables.buildLog.level, filterLevel as BuildLogLevel));
	}

	const logs = await db
		.select()
		.from(tables.buildLog)
		.where(and(...conditions))
		.orderBy(desc(tables.buildLog.id))
		.limit(limit);

	const [countResult] = await db
		.select({ count: sql<number>`count(*)` })
		.from(tables.buildLog)
		.where(and(...conditions));

	return c.json({
		logs: logs.reverse().map((log) => ({
			id: log.id,
			createdAt: log.createdAt.toISOString(),
			level: log.level,
			message: normalizeLogMessage(log.message),
			command: log.command,
			deploymentId: log.deploymentId,
		})),
		total: Number(countResult?.count || 0),
		limit,
	});
});

export default projects;
