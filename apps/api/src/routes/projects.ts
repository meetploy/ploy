import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { Octokit } from "@octokit/rest";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { requestLogsSchema } from "@/lib/analytics-hourly.js";
import { assertProjectOrganizationActive } from "@/lib/billing.js";
import {
	readRequestLogPage,
	attributionSchema,
	diagnosticTimelineSchema,
	requestCallerSchema,
	requestTriggerSchema,
} from "@/lib/request-diagnostics.js";
import { getTimeThreshold } from "@/lib/time.js";
import {
	assertOrganizationMember,
	requireProjectOrgRoleForMutations,
} from "@/middleware/organization-role.js";
import { createPendingDeployment } from "@/services/deployment.js";
import { reconcileGitHubInstallation } from "@/services/github-installation.js";
import { moveProjectToOrganization } from "@/services/project-move.js";
import {
	assertOrganizationAccess,
	assertProjectLimit,
	createProjectWithInitialDeployment,
	upsertRepositoryFromGitHub,
} from "@/services/project-provision.js";
import {
	getGitHubRepositoryAccess,
	assertPloyGitEnabled,
} from "@/services/repository-access.js";
import {
	changeRequestLogSetting,
	readRequestLogSetting,
	restartRequestLogsCleanup,
} from "@/services/request-log-setting.js";
import { createPloyRepository } from "@/services/storage-repository.js";
import {
	buildDeploymentUrls,
	buildProjectUrls,
	deploymentUrlsSchema,
	getVerifiedDomains,
	projectUrlsSchema,
} from "@/utils/deployment-urls.js";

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
	ne,
	OrganizationStatus,
	ProjectStatus,
	RepositoryProvider,
	RequestLogs,
	sql,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	canManageOrganization,
	consoleLinesSince,
	getMaxBranchLength,
	isReservedDeploymentSubdomain,
	normalizeLogMessage,
	sanitizeBranchForUrl,
	validateDeploySkipMarkers,
	validateIgnoredBranchesPattern,
} from "@meetploy/shared";
import {
	getSourceProvider,
	SourceAuthError,
	type ResolvedRef,
} from "@meetploy/source";
import { isSafePloyConfigPath } from "@meetploy/tools";
import { ANALYTICS_KINDS } from "@meetploy/tools/analytics-request-logs";

import type { ServerTypes } from "@/vars.js";
import type {
	ProjectKind,
	ProjectVisibility,
	BuildLogLevel,
	LiveLogLevel,
	DeploymentProtection,
} from "@meetploy/db";
import type { Context } from "hono";

export const projects = new OpenAPIHono<ServerTypes>();
projects.use(
	"/:id/*",
	requireProjectOrgRoleForMutations("id", ["PATCH", "DELETE"]),
);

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
	ployConfigPath: z.string().nullable(),
	deployIgnoredBranches: z.string().nullable(),
	deploySkipMarkers: z.array(z.string()),
	deploymentProtection: z.enum(["none", "previews", "all"]),
	requestLogs: z.enum(["full", "off"]),
	urls: projectUrlsSchema.optional(),
});

const createProjectSchema = z.object({
	name: z.string().min(1).max(255),
	organizationId: z.string().min(1),
	/**
	 * Where the code lives. Defaults to "github" for existing clients. With
	 * "ploy", pass `repositoryId` of a Ploy Git repository in the organization
	 * or `newRepository` to create one.
	 */
	source: z.enum(["github", "ploy"]).optional(),
	repositoryId: z.string().min(1).optional(),
	newRepository: z
		.object({
			name: z.string().min(1).max(100),
			defaultBranch: z.string().min(1).max(200).optional(),
		})
		.optional(),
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
		.refine((value) => !isReservedDeploymentSubdomain(value), {
			message: "This deployment URL is reserved",
		})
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
		project: {
			...project,
			urls: buildProjectUrls(
				project.deploymentUrl,
				await getVerifiedDomains(project.id),
			),
		},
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

			await tx
				.update(tables.projectCronBinding)
				.set({ deploymentHost: deploymentUrl })
				.where(eq(tables.projectCronBinding.projectId, id));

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
			description: "Project moved to the target organization successfully.",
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
		409: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description:
				"The project uses databases, sign-in, state, queues, workflows, timers, caches or file storage, which belong to its organization, or it was moved or deleted in the meantime.",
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

	// The user must be an owner or admin of the project's current organization
	const sourceMembership = userOrgs.find(
		(uo) => uo.organization?.id === project.organizationId,
	);

	if (!sourceMembership || !canManageOrganization(sourceMembership.role)) {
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

	if (!canManageOrganization(targetMembership.role)) {
		throw new HTTPException(403, {
			message:
				"You must be an owner or admin of the target organization to move the project",
		});
	}

	const updatedProject = await moveProjectToOrganization(
		project,
		organizationId,
	);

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

const updateDeploymentProtection = createRoute({
	method: "patch",
	path: "/{id}/deployment-protection",
	description:
		"Choose which deployment URLs require signing in with a Ploy account in the project's organization. Owners and admins only.",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						deploymentProtection: z.enum(["none", "previews", "all"]),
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
			description: "Deployment protection updated successfully.",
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

// Owner/admin access is enforced for every PATCH under /:id/* by the
// requireProjectOrgRoleForMutations middleware above.
projects.openapi(updateDeploymentProtection, async (c) => {
	const { id } = c.req.param();
	const { deploymentProtection } = c.req.valid("json");

	const [updatedProject] = await db
		.update(tables.project)
		.set({
			deploymentProtection: deploymentProtection as DeploymentProtection,
		})
		.where(
			and(
				eq(tables.project.id, id),
				ne(tables.project.status, ProjectStatus.DELETED),
			),
		)
		.returning();

	if (!updatedProject) {
		throw new HTTPException(404, { message: "Project not found" });
	}

	return c.json(
		{
			message: "Deployment protection updated successfully",
			project: updatedProject,
		},
		200,
	);
});

const requestLogSettingSchema = z.object({
	requestLogs: z.enum(["full", "off"]),
	available: z.boolean().openapi({
		description: "Whether request logs can be turned off on this installation",
	}),
	analyticsInUse: z.array(z.enum(ANALYTICS_KINDS)).openapi({
		description:
			"Analytics that collect data at the moment. They store the time of each visit, so they are turned off together with the request logs.",
	}),
	appliesAt: z.date().nullable().openapi({
		description:
			"When every request follows the last change; null once that time has passed",
	}),
	changes: z
		.array(
			z.object({
				id: z.string(),
				createdAt: z.date(),
				oldValue: z.enum(["full", "off"]),
				newValue: z.enum(["full", "off"]),
				user: z
					.object({ id: z.string(), name: z.string().nullable() })
					.nullable(),
			}),
		)
		.openapi({ description: "The last changes, newest first" }),
	cleanup: z
		.object({
			status: z.enum(["waiting", "running", "completed"]),
			startedAt: z.date(),
			completedAt: z.date().nullable(),
			rows: z.number().int().openapi({
				description: "Stored entries deleted or stripped so far",
			}),
			lastError: z.string().nullable().openapi({
				description: "Set while the last attempt failed. It is tried again.",
			}),
		})
		.nullable()
		.openapi({
			description:
				"The deletion of what was stored about requests before the request logs were turned off; null if they never were",
		}),
});

const requestLogSettingResponses = {
	200: {
		content: {
			"application/json": { schema: requestLogSettingSchema.openapi({}) },
		},
		description: "The request logs setting and its changes.",
	},
	404: {
		content: {
			"application/json": { schema: z.object({ message: z.string() }) },
		},
		description: "Project not found.",
	},
};

const getRequestLogSetting = createRoute({
	method: "get",
	path: "/{id}/request-log-setting",
	description:
		"Read whether the project keeps request logs, and who changed that. Every member of the organization may read it.",
	request: { params: z.object({ id: z.string() }) },
	responses: requestLogSettingResponses,
});

projects.openapi(getRequestLogSetting, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id } = c.req.valid("param");
	const project = await db.query.project.findFirst({
		where: {
			id: { eq: id },
			organization: {
				status: { ne: OrganizationStatus.DELETED },
				userOrganizations: { userId: { eq: user.id } },
			},
		},
		columns: { id: true },
	});
	if (!project) {
		throw new HTTPException(404, { message: "Project not found" });
	}
	return c.json(await readRequestLogSetting(id), 200);
});

const updateRequestLogSetting = createRoute({
	method: "patch",
	path: "/{id}/request-log-setting",
	description:
		"Choose whether the project keeps request logs. With `off`, requests are only counted for billing. Turning them off deletes the request data stored so far, which must be confirmed with `deleteStoredRequestData`. Web and product analytics cannot be on at the same time; if one is, `turnOffAnalytics` must confirm that it is turned off too. Owners and admins only.",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			required: true,
			content: {
				"application/json": {
					schema: z
						.strictObject({
							requestLogs: z.enum(["full", "off"]),
							deleteStoredRequestData: z.literal("DELETE").optional().openapi({
								description:
									"Required to turn request logs off: confirms that the stored request data of the project is deleted for good.",
							}),
							turnOffAnalytics: z.literal(true).optional().openapi({
								description:
									"Required to turn request logs off while `analyticsInUse` is not empty.",
							}),
						})
						.refine(
							(body) =>
								body.requestLogs === "full" ||
								body.deleteStoredRequestData === "DELETE",
							{
								path: ["deleteStoredRequestData"],
								message:
									'Turning request logs off deletes the stored request data of the project. Confirm it with "DELETE".',
							},
						),
				},
			},
		},
	},
	responses: {
		...requestLogSettingResponses,
		409: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description:
				"Request logs cannot be turned off on this installation, or analytics are on and `turnOffAnalytics` is missing.",
		},
	},
});

// Owner/admin access is enforced for every PATCH under /:id/* by the
// requireProjectOrgRoleForMutations middleware above.
projects.openapi(updateRequestLogSetting, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id } = c.req.valid("param");
	const { requestLogs, turnOffAnalytics } = c.req.valid("json");
	await changeRequestLogSetting({
		projectId: id,
		userId: user.id,
		requestLogs: requestLogs as RequestLogs,
		turnOffAnalytics: turnOffAnalytics ?? false,
	});
	return c.json(await readRequestLogSetting(id), 200);
});

const restartCleanupOfRequestLogs = createRoute({
	method: "post",
	path: "/{id}/request-log-setting/restart-cleanup",
	description:
		"Start the deletion of the stored request data over, while request logs are off. Turning them off has started it already, so this is only needed if data came back, for example with a restored backup. Owners and admins only.",
	request: { params: z.object({ id: z.string() }) },
	responses: {
		...requestLogSettingResponses,
		403: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Only organization owners and admins may do this.",
		},
		409: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Request logs are on.",
		},
	},
});

projects.use(
	"/:id/request-log-setting/restart-cleanup",
	requireProjectOrgRoleForMutations("id", ["POST"]),
);
projects.openapi(restartCleanupOfRequestLogs, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id } = c.req.valid("param");
	await restartRequestLogsCleanup(id);
	return c.json(await readRequestLogSetting(id), 200);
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

const updateProjectDeployRules = createRoute({
	method: "patch",
	path: "/{id}/deploy-rules",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						/** Regular expression; pushes to a matching branch are not deployed. Null clears it. */
						ignoredBranches: z.string().nullable().optional(),
						/** Commit message markers that skip a deployment, on top of the built-in ones. */
						skipMarkers: z.array(z.string()).optional(),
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
			description: "Deploy rules updated successfully.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Invalid deploy rules.",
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

projects.openapi(updateProjectDeployRules, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const { ignoredBranches, skipMarkers } = c.req.valid("json");

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
	});

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: id,
			},
			organizationId: {
				in: userOrgs.map((uo) => uo.organizationId),
			},
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	const updateData: Partial<typeof tables.project.$inferInsert> = {};

	if (ignoredBranches !== undefined) {
		const pattern = ignoredBranches?.trim() ?? "";
		if (pattern) {
			const error = validateIgnoredBranchesPattern(pattern);
			if (error) {
				throw new HTTPException(400, { message: error });
			}
		}
		updateData.deployIgnoredBranches = pattern || null;
	}

	if (skipMarkers !== undefined) {
		const markers = [
			...new Set(skipMarkers.map((marker) => marker.trim()).filter(Boolean)),
		];
		const error = validateDeploySkipMarkers(markers);
		if (error) {
			throw new HTTPException(400, { message: error });
		}
		updateData.deploySkipMarkers = markers;
	}

	const [updatedProject] = await db
		.update(tables.project)
		.set(updateData)
		.where(eq(tables.project.id, id))
		.returning();

	return c.json(
		{
			message: "Deploy rules updated successfully",
			project: updatedProject,
		},
		200,
	);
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

const createdProjectRepositorySchema = z.object({
	id: z.string(),
	provider: z.enum(["github", "ploy"]),
	name: z.string(),
	fullName: z.string(),
	defaultBranch: z.string(),
});

async function resolvePloyRepositoryForProject(
	userId: string,
	organizationId: string,
	repositoryId: string | undefined,
	newRepository: { name: string; defaultBranch?: string } | undefined,
) {
	assertPloyGitEnabled();
	await assertOrganizationMember(userId, organizationId);

	if (repositoryId) {
		const repository = await db.query.repository.findFirst({
			where: {
				id: { eq: repositoryId },
				provider: { eq: RepositoryProvider.PLOY },
				organizationId: { eq: organizationId },
			},
		});
		if (!repository) {
			throw new HTTPException(404, { message: "Repository not found" });
		}
		return repository;
	}

	if (!newRepository) {
		throw new HTTPException(400, {
			message: "Pass repositoryId or newRepository for a Ploy Git project",
		});
	}

	return await createPloyRepository({
		organizationId,
		userId,
		name: newRepository.name,
		defaultBranch: newRepository.defaultBranch,
	});
}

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
						repository: createdProjectRepositorySchema.optional(),
					}),
				},
			},
			description: "Project created successfully.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Invalid request.",
		},
		409: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "A repository with this name already exists.",
		},
		503: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Ploy Git is not enabled.",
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
		name,
		organizationId,
		source = "github",
		repositoryId,
		newRepository,
		description,
		visibility = "public",
		kind = "static",
		ployConfigPath,
	} = body;

	const organization = await assertOrganizationAccess(user.id, organizationId);
	await assertOrganizationMember(user.id, organizationId);

	if (ployConfigPath !== undefined && !isSafePloyConfigPath(ployConfigPath)) {
		throw new HTTPException(400, {
			message:
				"ployConfigPath must be a repo-relative path ending in 'ploy.yaml' (no '..' or absolute paths)",
		});
	}

	if (source === "ploy") {
		await assertProjectLimit(organizationId, organization.plan);
		const repository = await resolvePloyRepositoryForProject(
			user.id,
			organizationId,
			repositoryId,
			newRepository,
		);
		return await finishProjectCreation(c, {
			userId: user.id,
			organizationId,
			plan: organization.plan,
			repository,
			name,
			description,
			visibility: visibility as ProjectVisibility,
			kind: kind as ProjectKind,
			ployConfigPath,
		});
	}

	if (!repositoryId) {
		throw new HTTPException(400, {
			message: "repositoryId is required for GitHub projects",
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
			provider: {
				eq: RepositoryProvider.GITHUB,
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

	if (repository) {
		await getGitHubRepositoryAccess(user.id, repository.githubId);
	} else {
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

			repository = await upsertRepositoryFromGitHub(user.id, githubRepo);

			logger.info("Repository created in database", {
				repositoryId: repository.id,
				githubId: githubRepo.id,
				fullName: githubRepo.full_name,
			});
		} catch (error) {
			if (error instanceof HTTPException) {
				throw error;
			}
			logger.error(
				"Failed to fetch or create repository",
				error instanceof Error ? error : new Error(String(error)),
			);
			throw new HTTPException(500, {
				message: "Failed to fetch repository from GitHub",
			});
		}
	}

	if (!repository.githubInstallationId) {
		const installation = await reconcileGitHubInstallation(repository);
		if (installation) {
			repository = {
				...repository,
				githubInstallationId: installation.id,
			};
		}
	}

	return await finishProjectCreation(c, {
		userId: user.id,
		organizationId,
		plan: organization.plan,
		repository,
		name,
		description,
		visibility: visibility as ProjectVisibility,
		kind: kind as ProjectKind,
		ployConfigPath,
	});
});

async function finishProjectCreation(
	c: Context<ServerTypes>,
	options: {
		userId: string;
		organizationId: string;
		plan: string | null;
		repository: typeof tables.repository.$inferSelect;
		name: string;
		description?: string;
		visibility: ProjectVisibility;
		kind: ProjectKind;
		ployConfigPath?: string;
	},
) {
	const { repository, organizationId, ployConfigPath } = options;
	const repositoryRef = {
		id: repository.id,
		provider: repository.provider,
		name: repository.name,
		fullName: repository.fullName,
		defaultBranch: repository.defaultBranch,
	};

	await assertProjectLimit(organizationId, options.plan);

	// Idempotency: if a non-deleted project already exists for this
	// repository + ployConfigPath, return it instead of creating a duplicate.
	// Concurrent retries from the multi-project picker are safe.
	if (ployConfigPath) {
		const existing = await db.query.project.findFirst({
			where: {
				organizationId: { eq: organizationId },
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
			return c.json({ project: existing, repository: repositoryRef }, 201);
		}
	}

	const { project: newProject } = await createProjectWithInitialDeployment({
		userId: options.userId,
		organizationId,
		repository,
		name: options.name,
		description: options.description || null,
		visibility: options.visibility,
		kind: options.kind,
		ployConfigPath,
	});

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

	return c.json(
		{
			project: {
				...newProject,
				urls: buildProjectUrls(newProject.deploymentUrl, []),
			},
			repository: repositoryRef,
		},
		201,
	);
}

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
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Only organization owners and admins can delete projects.",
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
	clearCache: z
		.boolean()
		.optional()
		.default(false)
		.describe(
			"Build in a fresh environment instead of reusing the branch's build cache",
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
		urls: deploymentUrlsSchema,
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

projects.openapi(deployProject, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const { ref, clearCache } = c.req.valid("json");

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

	await assertOrganizationMember(user.id, project.organizationId);

	if (!project.repository) {
		throw new HTTPException(400, {
			message: "Project has no connected repository",
		});
	}

	let resolvedRef: ResolvedRef;
	try {
		resolvedRef = await getSourceProvider(project.repository, {
			userId: user.id,
		}).resolveRef(ref);
	} catch (error) {
		if (error instanceof SourceAuthError) {
			throw new HTTPException(401, {
				message: "GitHub account not connected",
			});
		}
		throw new HTTPException(400, {
			message: error instanceof Error ? error.message : "Failed to resolve ref",
		});
	}

	await assertProjectOrganizationActive(project.id);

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
					clearCache,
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
			null,
			clearCache,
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
				urls: buildDeploymentUrls(deployment, project.deploymentUrl, {
					production: deployment.branch === project.repository.defaultBranch,
					domains: await getVerifiedDomains(project.id, deployment.branch),
				}),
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
	requestId: z.string().nullable().optional(),
	attribution: attributionSchema.nullable().optional(),
	diagnosticTimeline: diagnosticTimelineSchema.optional(),
	method: z.string().nullable(),
	path: z.string().nullable(),
	statusCode: z.number().nullable(),
	wallTime: z.number().nullable(),
	cpuTime: z.number().nullable().optional(),
	headers: z.record(z.string(), z.string()).optional(),
	clientIp: z.string().nullable().optional(),
	url: z.string().nullable().optional(),
	outcome: z.string().nullable().optional(),
	responseContentType: z.string().nullable().optional(),
	origin: z.string().nullable().optional(),
	requestSize: z.number().nullable().optional(),
	responseSize: z.number().nullable().optional(),
	caller: requestCallerSchema.nullable().optional(),
	trigger: requestTriggerSchema.nullable().optional(),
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
	deploymentId: z.string().nullable(),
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
						requestLogs: requestLogsSchema,
						logs: z.array(requestLogSchema),
						total: z.number().nullable(),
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

	if (targetDeploymentId && !deploymentIds.includes(targetDeploymentId)) {
		throw new HTTPException(404, { message: "Deployment not found" });
	}

	const timeThreshold = timeRange ? getTimeThreshold(timeRange) : null;

	const conditions = [];
	if (targetDeploymentId) {
		conditions.push(eq(tables.liveLog.deploymentId, targetDeploymentId));
	} else {
		conditions.push(inArray(tables.liveLog.deploymentId, deploymentIds));
	}
	if (timeThreshold) {
		conditions.push(
			gte(
				tables.liveLog.timestamp,
				consoleLinesSince(timeThreshold, project.requestLogs),
			),
		);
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
			...[tables.liveLog.timestamp, tables.liveLog.sequence].map((column) =>
				timeRange ? asc(column) : desc(column),
			),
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

	const { requestLogs } = project;
	if (requestLogs === RequestLogs.OFF) {
		return c.json({ requestLogs, logs: [], total: null, limit });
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
		return c.json({ requestLogs, logs: [], total: 0, limit });
	}

	if (targetDeploymentId && !deploymentIds.includes(targetDeploymentId)) {
		throw new HTTPException(404, { message: "Deployment not found" });
	}
	const timeThreshold = timeRange ? getTimeThreshold(timeRange) : null;

	const page = await readRequestLogPage({
		projectId,
		deploymentIds,
		deploymentId: targetDeploymentId,
		since: timeThreshold,
		traceId: filterTraceId,
		limit,
		ascending: !!timeRange,
	});

	return c.json({
		requestLogs,
		logs: page.logs.map((log) => ({
			id: log.id,
			createdAt: log.createdAt.toISOString(),
			timestamp: log.timestamp.toISOString(),
			deploymentId: log.deploymentId,
			level: "log" as const,
			message: {
				http: {
					requestId: log.requestId,
					attribution: log.attribution,
					diagnosticTimeline: log.diagnosticTimeline,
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
					caller: log.caller,
					trigger: log.trigger,
				},
			},
			traceId: log.traceId,
		})),
		total: page.total,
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

	if (targetDeploymentId && !deploymentIds.includes(targetDeploymentId)) {
		throw new HTTPException(404, { message: "Deployment not found" });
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
