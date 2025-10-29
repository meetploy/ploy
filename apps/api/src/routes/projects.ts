import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { Octokit } from "@octokit/rest";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { PROJECT_LIMITS } from "@/constants.js";
import { getTimeThreshold } from "@/lib/time.js";
import {
	createPendingDeployment,
	generateProjectDeploymentUrl,
} from "@/services/deployment.js";

import {
	and,
	asc,
	db,
	desc,
	eq,
	getGitHubToken,
	gte,
	inArray,
	OrganizationStatus,
	ProjectStatus,
	sql,
	tables,
} from "@ploy/db";
import { logger } from "@ploy/logger";

import type { ServerTypes } from "@/vars.js";
import type {
	ProjectKind,
	ProjectVisibility,
	DeploymentLogLevel,
	LiveLogLevel,
} from "@ploy/db";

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
	buildCommand: z.string().nullable(),
	buildCommandInInstallBase: z.boolean(),
});

const createProjectSchema = z.object({
	name: z.string().min(1).max(255),
	organizationId: z.string().min(1),
	repositoryId: z.string().optional(),
	description: z.string().optional(),
	visibility: z.enum(["public", "private"]).optional(),
});

const createDocumentationProjectSchema = z.object({
	name: z.string().min(1).max(255),
	organizationId: z.string().min(1),
	repositoryId: z.string().min(1),
	description: z.string().optional(),
	visibility: z.enum(["public", "private"]).optional(),
	kind: z.enum(["static", "dynamic"]).optional(),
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

		// Update all deployments for this project to use the new URL
		// Get all deployments for this project
		const deployments = await db.query.deployment.findMany({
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

			await db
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

	const [updatedProject] = await db
		.update(tables.project)
		.set(updateData)
		.where(eq(tables.project.id, id))
		.returning();

	return c.json({
		message: "Project settings updated successfully",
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
	const { baseDirectory, installBase } = c.req.valid("json");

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
			description: "You do not have access to this organization.",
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
		name,
		organizationId,
		repositoryId,
		description,
		visibility = "public",
	} = body;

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

	const projectCount = existingProjects.length;
	const plan = userOrganization.organization?.plan || "free";
	const projectLimit = PROJECT_LIMITS[plan];

	if (projectCount >= projectLimit) {
		throw new HTTPException(403, {
			message: `You have reached the limit of ${projectLimit} projects for the ${plan} plan`,
		});
	}

	// Handle repository linking if repositoryId is provided
	let internalRepositoryId = null;
	let deploymentUrl: string;
	if (repositoryId) {
		// repositoryId is actually the GitHub repo ID, we need to find our internal ID
		const repository = await db.query.repository.findFirst({
			where: {
				githubId: {
					eq: parseInt(repositoryId, 10),
				},
				userId: {
					eq: user.id,
				},
			},
		});

		if (!repository) {
			throw new HTTPException(404, {
				message:
					"Repository not found in our system. Please connect it first through GitHub integration.",
			});
		}

		internalRepositoryId = repository.id;
		// Generate deployment URL from repository name
		deploymentUrl = await generateProjectDeploymentUrl(repository.name);
	} else {
		// Generate deployment URL from project name
		deploymentUrl = await generateProjectDeploymentUrl(name);
	}

	if (!deploymentUrl) {
		// TODO handle for repo creation
		throw new HTTPException(500, {
			message: "Failed to generate deployment URL",
		});
	}

	const [newProject] = await db
		.insert(tables.project)
		.values({
			name,
			organizationId,
			repositoryId: internalRepositoryId,
			description: description || null,
			visibility: visibility as ProjectVisibility,
			deploymentUrl,
		})
		.returning();

	// Trigger initial deployment if repository is linked
	if (internalRepositoryId) {
		try {
			const repoForDeploy = await db.query.repository.findFirst({
				where: {
					id: {
						eq: internalRepositoryId,
					},
				},
			});

			if (repoForDeploy) {
				const token = await getGitHubToken(user.id);
				if (!token) {
					logger.warn("No GitHub token found for initial deployment", {
						userId: user.id,
						repositoryId: internalRepositoryId,
					});
				} else {
					const octokit = new Octokit({ auth: token });
					const [owner, repo] = repoForDeploy.fullName.split("/");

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
							repoForDeploy.defaultBranch,
							deploymentUrl!,
							commitMessage,
						);

						logger.info("Initial deployment created for project", {
							projectId: newProject.id,
							repositoryId: internalRepositoryId,
							commitSha,
							deploymentId,
						});
					}
				}
			}
		} catch (deployError) {
			logger.warn("Failed to trigger initial deployment for project", {
				projectId: newProject.id,
				repositoryId: internalRepositoryId,
				error: deployError,
			});
		}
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

	await db.delete(tables.project).where(eq(tables.project.id, id));

	return c.json({
		message: "Project deleted successfully",
	});
});

const createDocumentationProject = createRoute({
	method: "post",
	path: "/documentation",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createDocumentationProjectSchema,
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
			description: "Documentation project created successfully.",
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

projects.openapi(createDocumentationProject, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const body = c.req.valid("json");
	const {
		name,
		organizationId,
		repositoryId,
		description,
		visibility = "public",
		kind = "static",
	} = body;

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

	// Find or create the repository in our system
	// Note: repositoryId is actually the GitHub repo ID, not our internal repo ID
	let repository = await db.query.repository.findFirst({
		where: {
			githubId: {
				eq: parseInt(repositoryId, 10),
			},
			userId: {
				eq: user.id,
			},
		},
	});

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

	const projectCount = existingProjects.length;
	const plan = userOrganization.organization?.plan || "free";
	const projectLimit = PROJECT_LIMITS[plan];

	if (projectCount >= projectLimit) {
		throw new HTTPException(403, {
			message: `You have reached the limit of ${projectLimit} projects for the ${plan} plan`,
		});
	}

	// Generate deployment URL from repository name
	const deploymentUrl = await generateProjectDeploymentUrl(repository.name);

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
		})
		.returning();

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

const liveLogSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	requestUrl: z.string(),
	level: z.enum(["log", "warn", "error", "info", "debug"]),
	message: z.any(),
	timestamp: z.string(),
	deploymentId: z.string(),
});

const requestLogSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	method: z.string(),
	path: z.string(),
	url: z.string(),
	statusCode: z.number().nullable(),
	clientIp: z.string().nullable(),
	wallTime: z.number().nullable(),
	cpuTime: z.number().nullable(),
	outcome: z.string().nullable(),
	timestamp: z.string(),
	deploymentId: z.string(),
});

const deploymentLogSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	level: z.enum(["info", "error", "warning"]),
	message: z.string(),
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
			level: z.enum(["log", "warn", "error", "info", "debug"]).optional(),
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
						logs: z.array(deploymentLogSchema),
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
			message: log.message,
			timestamp: log.timestamp.toISOString(),
			deploymentId: log.deploymentId,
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
			method: log.method,
			path: log.path,
			url: log.url,
			statusCode: log.statusCode,
			clientIp: log.clientIp,
			wallTime: log.wallTime,
			cpuTime: log.cpuTime,
			outcome: log.outcome,
			timestamp: log.timestamp.toISOString(),
			deploymentId: log.deploymentId,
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
		conditions.push(eq(tables.deploymentLog.deploymentId, targetDeploymentId));
	} else {
		conditions.push(inArray(tables.deploymentLog.deploymentId, deploymentIds));
	}
	if (filterLevel) {
		conditions.push(
			eq(tables.deploymentLog.level, filterLevel as DeploymentLogLevel),
		);
	}

	const logs = await db
		.select()
		.from(tables.deploymentLog)
		.where(and(...conditions))
		.orderBy(desc(tables.deploymentLog.id))
		.limit(limit);

	const [countResult] = await db
		.select({ count: sql<number>`count(*)` })
		.from(tables.deploymentLog)
		.where(and(...conditions));

	return c.json({
		logs: logs.reverse().map((log) => ({
			id: log.id,
			createdAt: log.createdAt.toISOString(),
			level: log.level,
			message: log.message,
			command: log.command,
			deploymentId: log.deploymentId,
		})),
		total: Number(countResult?.count || 0),
		limit,
	});
});

export default projects;
