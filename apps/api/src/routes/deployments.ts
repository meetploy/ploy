import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { getTimeThreshold } from "@/lib/time.js";

import {
	and,
	asc,
	db,
	DeploymentStatus,
	desc,
	eq,
	gte,
	inArray,
	sql,
	tables,
} from "@meetploy/db";
import {
	formatUnifiedLogMessage,
	getMaxBranchLength,
	sanitizeBranchForUrl,
} from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

export const deployments = new OpenAPIHono<ServerTypes>();

// Zod schemas
const deploymentStatusSchema = z.enum([
	"pending",
	"syncing",
	"building",
	"uploading",
	"success",
	"failure",
	"timeout",
	"canceled",
]);

const deploymentRepositorySchema = z.object({
	id: z.string(),
	name: z.string(),
	fullName: z.string(),
});

const deploymentProjectSchema = z.object({
	id: z.string(),
	name: z.string(),
	deploymentUrl: z.string(),
});

const deploymentSchema = z.object({
	id: z.string(),
	projectId: z.string(),
	commitSha: z.string(),
	commitMessage: z.string().nullable(),
	branch: z.string(),
	sanitizedBranch: z.string(),
	prNumber: z.number().nullable(),
	status: deploymentStatusSchema,
	errorMessage: z.string().nullable(),
	filesProcessed: z.number(),
	uploadedFiles: z.number(),
	baseUrl: z.string().nullable(),
	url: z.string(),
	buildLogs: z.string().nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
	startedAt: z.string().nullable(),
	completedAt: z.string().nullable(),
	project: deploymentProjectSchema,
	repository: deploymentRepositorySchema.nullable(),
	previewUrls: z
		.object({
			production: z.string().nullable(),
			sha: z.string(),
			branch: z.string().nullable(),
			customDomain: z.string().nullable(),
		})
		.optional(),
});

// Route definitions
const getDeploymentRoute = createRoute({
	method: "get",
	path: "/{deploymentId}",
	request: {
		params: z.object({
			deploymentId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						deployment: deploymentSchema,
					}),
				},
			},
			description: "Deployment details",
		},
	},
});

const listDeploymentsRoute = createRoute({
	method: "get",
	path: "/",
	request: {
		query: z.object({
			projectId: z.string().optional(),
			repositoryId: z.string().optional(),
			branch: z.string().optional(),
			limit: z.string().optional(),
			offset: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						deployments: z.array(deploymentSchema),
						total: z.number(),
						limit: z.number(),
						offset: z.number(),
					}),
				},
			},
			description: "List of deployments",
		},
	},
});

const listDeploymentsByOrgRoute = createRoute({
	method: "get",
	path: "/by-org/{orgId}",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		query: z.object({
			commitSha: z.string().optional(),
			branch: z.string().optional(),
			projectId: z.string().optional(),
			latestPerProject: z.enum(["true", "false"]).optional(),
			limit: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						deployments: z.array(deploymentSchema),
						total: z.number(),
					}),
				},
			},
			description: "List of deployments for an organization",
		},
	},
});

const retryDeploymentRoute = createRoute({
	method: "post",
	path: "/{deploymentId}/retry",
	request: {
		params: z.object({
			deploymentId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						clearCache: z.boolean().optional().default(false),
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
						success: z.boolean(),
						message: z.string(),
						newDeploymentId: z.string(),
					}),
				},
			},
			description: "Deployment retry initiated",
		},
	},
});

const rollbackDeploymentRoute = createRoute({
	method: "post",
	path: "/{deploymentId}/rollback",
	request: {
		params: z.object({
			deploymentId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						success: z.boolean(),
						message: z.string(),
					}),
				},
			},
			description: "Deployment rollback successful",
		},
	},
});

const cancelDeploymentRoute = createRoute({
	method: "post",
	path: "/{deploymentId}/cancel",
	request: {
		params: z.object({
			deploymentId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						success: z.boolean(),
						message: z.string(),
					}),
				},
			},
			description: "Deployment cancellation initiated",
		},
	},
});

const buildLogSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	level: z.enum(["info", "error", "warning"]),
	message: z.string(),
	command: z.string().nullable(),
});

const getDeploymentLogsRoute = createRoute({
	method: "get",
	path: "/{deploymentId}/logs",
	request: {
		params: z.object({
			deploymentId: z.string(),
		}),
		query: z.object({
			limit: z.string().optional(),
			offset: z.string().optional(),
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
						offset: z.number(),
					}),
				},
			},
			description: "Deployment logs",
		},
	},
});

const liveLogSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	requestUrl: z.string(),
	level: z.enum(["log", "warn", "error", "info", "debug", "trace"]),
	message: z.string(),
	timestamp: z.string(),
	traceId: z.string().nullable().optional(),
	metadata: z.unknown().nullable().optional(),
});

const getLiveLogsRoute = createRoute({
	method: "get",
	path: "/{deploymentId}/live-logs",
	request: {
		params: z.object({
			deploymentId: z.string(),
		}),
		query: z.object({
			limit: z.string().optional(),
			timeRange: z
				.enum(["1m", "30m", "1h", "4h", "12h", "24h", "7d", "30d"])
				.optional(),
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
			description: "Live runtime logs",
		},
	},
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
	traceId: z.string().nullable().optional(),
});

const getRequestLogsRoute = createRoute({
	method: "get",
	path: "/{deploymentId}/request-logs",
	request: {
		params: z.object({
			deploymentId: z.string(),
		}),
		query: z.object({
			limit: z.string().optional(),
			timeRange: z
				.enum(["1m", "30m", "1h", "4h", "12h", "24h", "7d", "30d"])
				.optional(),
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
			description: "HTTP request logs",
		},
	},
});

// Route handlers
deployments.openapi(getDeploymentRoute, async (c) => {
	const user = c.get("user");
	const { deploymentId } = c.req.valid("param");

	const [deployment] = await db.query.deployment.findMany({
		where: { id: { eq: deploymentId } },
		with: {
			project: {
				with: {
					repository: true,
					organization: true,
				},
			},
		},
		limit: 1,
	});

	if (!deployment || !deployment.project) {
		throw new HTTPException(404, { message: "Deployment not found" });
	}

	// Verify user has access to this deployment's project repository
	if (
		deployment.project.repository &&
		deployment.project.repository.userId !== user!.id
	) {
		throw new HTTPException(403, { message: "Unauthorized" });
	}

	// Calculate preview URLs
	const shortCommitSha = deployment.commitSha.substring(0, 7);
	const baseDeploymentUrl = deployment.project.deploymentUrl;

	// SHA-based preview URL (direct link to this specific deployment)
	const shaPreviewUrl = `${baseDeploymentUrl}--${shortCommitSha}`;

	// Check if this is the latest successful deployment on this branch
	const latestOnBranch = await db.query.deployment.findFirst({
		where: {
			projectId: deployment.projectId,
			branch: deployment.branch,
			status: DeploymentStatus.SUCCESS,
		},
		columns: { id: true },
		orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
	});

	// Branch-based preview URL: Only if this is the latest successful deployment on this branch
	let branchPreviewUrl: string | null = null;
	if (latestOnBranch && latestOnBranch.id === deployment.id) {
		branchPreviewUrl = `${baseDeploymentUrl}---${deployment.sanitizedBranch}`;
	}

	// Production URL: Only if this is on the default branch and is the latest successful deployment
	let productionUrl: string | null = null;
	if (
		deployment.project.repository &&
		deployment.branch === deployment.project.repository.defaultBranch &&
		latestOnBranch &&
		latestOnBranch.id === deployment.id
	) {
		productionUrl = baseDeploymentUrl;
	}

	// Custom domain URL: Only if there's a verified custom domain pointing to this branch and this is the latest deployment on that branch
	let customDomainUrl: string | null = null;
	if (latestOnBranch && latestOnBranch.id === deployment.id) {
		const verifiedCustomDomain = await db.query.customDomain.findFirst({
			where: {
				projectId: deployment.projectId,
				branch: deployment.branch,
				verified: true,
			},
		});
		if (verifiedCustomDomain) {
			customDomainUrl = verifiedCustomDomain.domain;
		}
	}

	return c.json({
		deployment: {
			id: deployment.id,
			projectId: deployment.projectId,
			commitSha: deployment.commitSha,
			commitMessage: deployment.commitMessage,
			branch: deployment.branch,
			sanitizedBranch: deployment.sanitizedBranch,
			prNumber: deployment.prNumber,
			status: deployment.status,
			errorMessage: deployment.errorMessage,
			filesProcessed: deployment.filesProcessed,
			uploadedFiles: deployment.uploadedFiles,
			baseUrl: deployment.baseUrl,
			url: deployment.url,
			buildLogs: deployment.buildLogs,
			createdAt: deployment.createdAt.toISOString(),
			updatedAt: deployment.updatedAt.toISOString(),
			startedAt: deployment.startedAt?.toISOString() ?? null,
			completedAt: deployment.completedAt?.toISOString() ?? null,
			project: {
				id: deployment.project.id,
				name: deployment.project.name,
				deploymentUrl: deployment.project.deploymentUrl,
			},
			repository: deployment.project.repository
				? {
						id: deployment.project.repository.id,
						name: deployment.project.repository.name,
						fullName: deployment.project.repository.fullName,
					}
				: null,
			previewUrls: {
				production: productionUrl,
				sha: shaPreviewUrl,
				branch: branchPreviewUrl,
				customDomain: customDomainUrl,
			},
		},
	});
});

deployments.openapi(listDeploymentsRoute, async (c) => {
	const user = c.get("user");
	const {
		projectId,
		repositoryId,
		branch,
		limit: limitStr,
		offset: offsetStr,
	} = c.req.valid("query");

	const limit = Math.min(parseInt(limitStr ?? "20", 10), 100);
	const offset = parseInt(offsetStr ?? "0", 10);

	// Get user's repositories to filter projects
	const userRepos = await db
		.select({ id: tables.repository.id })
		.from(tables.repository)
		.where(eq(tables.repository.userId, user!.id));

	const repoIds = userRepos.map((r) => r.id);

	if (repoIds.length === 0) {
		return c.json({
			deployments: [],
			total: 0,
			limit,
			offset,
		});
	}

	// Build where conditions
	const conditions = [eq(tables.repository.userId, user!.id)];

	if (projectId) {
		conditions.push(eq(tables.deployment.projectId, projectId));
	}

	if (repositoryId) {
		conditions.push(eq(tables.project.repositoryId, repositoryId));
	}

	if (branch) {
		conditions.push(eq(tables.deployment.branch, branch));
	}

	const whereConditions = and(...conditions);

	const deploymentsQuery = db
		.select({
			deployment: tables.deployment,
			project: tables.project,
			repository: tables.repository,
		})
		.from(tables.deployment)
		.innerJoin(
			tables.project,
			eq(tables.deployment.projectId, tables.project.id),
		)
		.leftJoin(
			tables.repository,
			eq(tables.project.repositoryId, tables.repository.id),
		)
		.where(whereConditions)
		.orderBy(desc(tables.deployment.createdAt))
		.limit(limit)
		.offset(offset);

	const deploymentsResult = await deploymentsQuery;

	return c.json({
		deployments: deploymentsResult.map((d) => ({
			id: d.deployment.id,
			projectId: d.deployment.projectId,
			commitSha: d.deployment.commitSha,
			commitMessage: d.deployment.commitMessage,
			branch: d.deployment.branch,
			sanitizedBranch: d.deployment.sanitizedBranch,
			prNumber: d.deployment.prNumber,
			status: d.deployment.status,
			errorMessage: d.deployment.errorMessage,
			filesProcessed: d.deployment.filesProcessed,
			uploadedFiles: d.deployment.uploadedFiles,
			baseUrl: d.deployment.baseUrl,
			url: d.deployment.url,
			buildLogs: d.deployment.buildLogs,
			createdAt: d.deployment.createdAt.toISOString(),
			updatedAt: d.deployment.updatedAt.toISOString(),
			startedAt: d.deployment.startedAt?.toISOString() ?? null,
			completedAt: d.deployment.completedAt?.toISOString() ?? null,
			project: {
				id: d.project.id,
				name: d.project.name,
				deploymentUrl: d.project.deploymentUrl,
			},
			repository: d.repository
				? {
						id: d.repository.id,
						name: d.repository.name,
						fullName: d.repository.fullName,
					}
				: null,
		})),
		total: deploymentsResult.length,
		limit,
		offset,
	});
});

deployments.openapi(listDeploymentsByOrgRoute, async (c) => {
	const user = c.get("user");
	const { orgId } = c.req.valid("param");
	const {
		commitSha,
		branch,
		projectId,
		latestPerProject,
		limit: limitStr,
	} = c.req.valid("query");

	const limit = Math.min(parseInt(limitStr ?? "50", 10), 100);

	// Verify user has access to this organization
	const userOrg = await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: user!.id },
			organizationId: { eq: orgId },
		},
	});

	if (!userOrg) {
		throw new HTTPException(403, { message: "Unauthorized" });
	}

	// Build where conditions - filter by projects in this org
	const conditions = [eq(tables.project.organizationId, orgId)];

	if (commitSha) {
		conditions.push(eq(tables.deployment.commitSha, commitSha));
	}

	if (branch) {
		conditions.push(eq(tables.deployment.branch, branch));
	}

	if (projectId) {
		conditions.push(eq(tables.deployment.projectId, projectId));
	}

	const whereConditions = and(...conditions);

	const selection = {
		deployment: tables.deployment,
		project: tables.project,
		repository: tables.repository,
	};

	// With latestPerProject, DISTINCT ON keeps only the most recent deployment
	// per project in the database, so re-runs don't crowd out other projects.
	const deploymentsResult =
		latestPerProject === "true"
			? await db
					.selectDistinctOn([tables.deployment.projectId], selection)
					.from(tables.deployment)
					.innerJoin(
						tables.project,
						eq(tables.deployment.projectId, tables.project.id),
					)
					.leftJoin(
						tables.repository,
						eq(tables.project.repositoryId, tables.repository.id),
					)
					.where(whereConditions)
					.orderBy(
						tables.deployment.projectId,
						desc(tables.deployment.createdAt),
						desc(tables.deployment.id),
					)
					.limit(limit)
			: await db
					.select(selection)
					.from(tables.deployment)
					.innerJoin(
						tables.project,
						eq(tables.deployment.projectId, tables.project.id),
					)
					.leftJoin(
						tables.repository,
						eq(tables.project.repositoryId, tables.repository.id),
					)
					.where(whereConditions)
					.orderBy(desc(tables.deployment.createdAt))
					.limit(limit);

	if (latestPerProject === "true") {
		// DISTINCT ON forces ordering by projectId first; present newest-first
		deploymentsResult.sort(
			(a, b) =>
				b.deployment.createdAt.getTime() - a.deployment.createdAt.getTime(),
		);
	}

	// Get total count
	const [countResult] = await db
		.select({
			count:
				latestPerProject === "true"
					? sql<number>`count(distinct ${tables.deployment.projectId})`
					: sql<number>`count(*)`,
		})
		.from(tables.deployment)
		.innerJoin(
			tables.project,
			eq(tables.deployment.projectId, tables.project.id),
		)
		.where(whereConditions);

	return c.json({
		deployments: deploymentsResult.map((d) => ({
			id: d.deployment.id,
			projectId: d.deployment.projectId,
			commitSha: d.deployment.commitSha,
			commitMessage: d.deployment.commitMessage,
			branch: d.deployment.branch,
			sanitizedBranch: d.deployment.sanitizedBranch,
			prNumber: d.deployment.prNumber,
			status: d.deployment.status,
			errorMessage: d.deployment.errorMessage,
			filesProcessed: d.deployment.filesProcessed,
			uploadedFiles: d.deployment.uploadedFiles,
			baseUrl: d.deployment.baseUrl,
			url: d.deployment.url,
			buildLogs: d.deployment.buildLogs,
			createdAt: d.deployment.createdAt.toISOString(),
			updatedAt: d.deployment.updatedAt.toISOString(),
			startedAt: d.deployment.startedAt?.toISOString() ?? null,
			completedAt: d.deployment.completedAt?.toISOString() ?? null,
			project: {
				id: d.project.id,
				name: d.project.name,
				deploymentUrl: d.project.deploymentUrl,
			},
			repository: d.repository
				? {
						id: d.repository.id,
						name: d.repository.name,
						fullName: d.repository.fullName,
					}
				: null,
		})),
		total: Number(countResult?.count ?? 0),
	});
});

deployments.openapi(retryDeploymentRoute, async (c) => {
	const user = c.get("user");
	const { deploymentId } = c.req.valid("param");
	const body = c.req.valid("json");
	const clearCache = body?.clearCache ?? false;

	// Get the original deployment
	const [deployment] = await db.query.deployment.findMany({
		where: { id: { eq: deploymentId } },
		columns: { buildLogs: false },
		with: {
			project: {
				with: {
					repository: true,
				},
			},
		},
		limit: 1,
	});

	if (!deployment || !deployment.project) {
		throw new HTTPException(404, { message: "Deployment not found" });
	}

	// Verify user has access to this deployment's project repository
	if (
		deployment.project.repository &&
		deployment.project.repository.userId !== user!.id
	) {
		throw new HTTPException(403, { message: "Unauthorized" });
	}

	// Generate deployment-specific URL with short commit SHA
	const shortCommitSha = deployment.commitSha.substring(0, 7);
	const deploymentUrl = `${deployment.project.deploymentUrl}--${shortCommitSha}`;
	const maxBranchLength = getMaxBranchLength(deployment.project.deploymentUrl);
	const sanitizedBranch = sanitizeBranchForUrl(
		deployment.branch,
		maxBranchLength,
	);

	const newDeployment = await db
		.insert(tables.deployment)
		.values({
			projectId: deployment.projectId,
			commitSha: deployment.commitSha,
			commitMessage: deployment.commitMessage,
			branch: deployment.branch,
			sanitizedBranch,
			prNumber: deployment.prNumber,
			status: DeploymentStatus.PENDING,
			url: deploymentUrl,
			clearCache,
		})
		.returning();

	return c.json({
		success: true,
		message: "Deployment retry initiated",
		newDeploymentId: newDeployment[0].id,
	});
});

deployments.openapi(rollbackDeploymentRoute, async (c) => {
	const user = c.get("user");
	const { deploymentId } = c.req.valid("param");

	// Get the deployment to rollback to
	const [deployment] = await db.query.deployment.findMany({
		where: { id: { eq: deploymentId } },
		columns: { buildLogs: false },
		with: {
			project: {
				with: {
					repository: true,
				},
			},
		},
		limit: 1,
	});

	if (!deployment || !deployment.project) {
		throw new HTTPException(404, { message: "Deployment not found" });
	}

	// Verify user has access to this deployment's project repository
	if (
		deployment.project.repository &&
		deployment.project.repository.userId !== user!.id
	) {
		throw new HTTPException(403, { message: "Unauthorized" });
	}

	// Verify deployment is successful
	if (deployment.status !== DeploymentStatus.SUCCESS) {
		throw new HTTPException(400, {
			message: "Can only rollback to successful deployments",
		});
	}

	// Only default-branch deployments may serve as the project's production
	// deployment. Allowing a feature-branch deployment to be promoted via
	// rollback would surface it on the project's production URL and any
	// configured custom domain — which violates the invariant enforced by the
	// deployment resolver.
	if (!deployment.project.repository) {
		throw new HTTPException(400, {
			message: "Cannot rollback projects without a connected repository",
		});
	}

	if (deployment.branch !== deployment.project.repository.defaultBranch) {
		throw new HTTPException(400, {
			message:
				"Can only rollback to deployments on the repository's default branch",
		});
	}

	// Update project's latestDeploymentId to this deployment
	await db
		.update(tables.project)
		.set({
			latestDeploymentId: deploymentId,
		})
		.where(eq(tables.project.id, deployment.projectId));

	return c.json({
		success: true,
		message: "Production deployment rolled back successfully",
	});
});

deployments.openapi(cancelDeploymentRoute, async (c) => {
	const user = c.get("user");
	const { deploymentId } = c.req.valid("param");

	// Get the deployment to cancel
	const [deployment] = await db.query.deployment.findMany({
		where: { id: { eq: deploymentId } },
		columns: { buildLogs: false },
		with: {
			project: {
				with: {
					repository: true,
				},
			},
		},
		limit: 1,
	});

	if (!deployment || !deployment.project) {
		throw new HTTPException(404, { message: "Deployment not found" });
	}

	// Verify user has access to this deployment's project repository
	if (
		deployment.project.repository &&
		deployment.project.repository.userId !== user!.id
	) {
		throw new HTTPException(403, { message: "Unauthorized" });
	}

	// Only in-progress deployments can be canceled
	const inProgressStatuses = [
		DeploymentStatus.PENDING,
		DeploymentStatus.SYNCING,
		DeploymentStatus.BUILDING,
		DeploymentStatus.UPLOADING,
	];

	if (!inProgressStatuses.includes(deployment.status)) {
		throw new HTTPException(400, {
			message: "Only in-progress deployments can be canceled",
		});
	}

	// Mark the deployment as canceled immediately. The guard on the current
	// status prevents a race where the builder finishes (success/failure) just
	// before this update lands. The builder polls for the canceled status and
	// stops the in-progress build (killing any running build process).
	const canceled = await db
		.update(tables.deployment)
		.set({
			status: DeploymentStatus.CANCELED,
			completedAt: new Date(),
		})
		.where(
			and(
				eq(tables.deployment.id, deploymentId),
				inArray(tables.deployment.status, inProgressStatuses),
			),
		)
		.returning();

	if (canceled.length === 0) {
		throw new HTTPException(400, {
			message: "Deployment is no longer in progress",
		});
	}

	return c.json({
		success: true,
		message: "Deployment canceled",
	});
});

deployments.openapi(getDeploymentLogsRoute, async (c) => {
	const user = c.get("user");
	const { deploymentId } = c.req.valid("param");
	const { limit: limitStr, offset: offsetStr } = c.req.valid("query");

	const limit = Math.min(parseInt(limitStr ?? "1000", 10), 5000);
	const offset = parseInt(offsetStr ?? "0", 10);

	// Get deployment and verify access
	const [deployment] = await db.query.deployment.findMany({
		where: { id: { eq: deploymentId } },
		columns: { buildLogs: false },
		with: {
			project: {
				with: {
					repository: true,
				},
			},
		},
		limit: 1,
	});

	if (!deployment || !deployment.project) {
		throw new HTTPException(404, { message: "Deployment not found" });
	}

	// Verify user has access to this deployment's project repository
	if (
		deployment.project.repository &&
		deployment.project.repository.userId !== user!.id
	) {
		throw new HTTPException(403, { message: "Unauthorized" });
	}

	// Fetch logs
	const logs = await db.query.buildLog.findMany({
		where: { deploymentId: { eq: deploymentId } },
		orderBy: (buildLog, { asc }) => [asc(buildLog.id)],
		limit,
		offset,
	});

	// Get total count
	const [countResult] = await db
		.select({ count: sql<number>`count(*)` })
		.from(tables.buildLog)
		.where(eq(tables.buildLog.deploymentId, deploymentId));

	return c.json({
		logs: logs.map((log) => ({
			id: log.id,
			createdAt: log.createdAt.toISOString(),
			level: log.level,
			message: formatUnifiedLogMessage(log.message),
			command: log.command,
		})),
		total: Number(countResult?.count ?? 0),
		limit,
		offset,
	});
});

deployments.openapi(getLiveLogsRoute, async (c) => {
	const user = c.get("user");
	const { deploymentId } = c.req.valid("param");
	const { limit: limitStr, timeRange } = c.req.valid("query");

	const limit = Math.min(parseInt(limitStr ?? "20", 10), 100);

	// Get deployment and verify access
	const [deployment] = await db.query.deployment.findMany({
		where: { id: { eq: deploymentId } },
		columns: { buildLogs: false },
		with: {
			project: {
				with: {
					repository: true,
				},
			},
		},
		limit: 1,
	});

	if (!deployment || !deployment.project) {
		throw new HTTPException(404, { message: "Deployment not found" });
	}

	// Verify user has access to this deployment's project repository
	if (
		deployment.project.repository &&
		deployment.project.repository.userId !== user!.id
	) {
		throw new HTTPException(403, { message: "Unauthorized" });
	}

	const timeThreshold = timeRange ? getTimeThreshold(timeRange) : null;

	// Build where conditions
	const conditions = [eq(tables.liveLog.deploymentId, deploymentId)];
	if (timeThreshold) {
		conditions.push(gte(tables.liveLog.timestamp, timeThreshold));
	}

	// Fetch logs
	const logs = await db
		.select()
		.from(tables.liveLog)
		.where(and(...conditions))
		.orderBy(asc(tables.liveLog.timestamp))
		.limit(limit);

	// Get total count
	const [countResult] = await db
		.select({ count: sql<number>`count(*)` })
		.from(tables.liveLog)
		.where(and(...conditions));

	return c.json({
		logs: logs.map((log) => ({
			id: log.id,
			createdAt: log.createdAt.toISOString(),
			requestUrl: log.requestUrl,
			level: log.level,
			message: formatUnifiedLogMessage(log.message),
			timestamp: log.timestamp.toISOString(),
			traceId: log.traceId,
			metadata: log.metadata,
		})),
		total: Number(countResult?.count ?? 0),
		limit,
	});
});

deployments.openapi(getRequestLogsRoute, async (c) => {
	const user = c.get("user");
	const { deploymentId } = c.req.valid("param");
	const { limit: limitStr, timeRange } = c.req.valid("query");

	const limit = Math.min(parseInt(limitStr ?? "20", 10), 100);

	// Get deployment and verify access
	const [deployment] = await db.query.deployment.findMany({
		where: { id: { eq: deploymentId } },
		columns: { buildLogs: false },
		with: {
			project: {
				with: {
					repository: true,
				},
			},
		},
		limit: 1,
	});

	if (!deployment || !deployment.project) {
		throw new HTTPException(404, { message: "Deployment not found" });
	}

	// Verify user has access to this deployment's project repository
	if (
		deployment.project.repository &&
		deployment.project.repository.userId !== user!.id
	) {
		throw new HTTPException(403, { message: "Unauthorized" });
	}

	const timeThreshold = timeRange ? getTimeThreshold(timeRange) : null;

	// Build where conditions
	const conditions = [eq(tables.requestLog.deploymentId, deploymentId)];
	if (timeThreshold) {
		conditions.push(gte(tables.requestLog.timestamp, timeThreshold));
	}

	// Fetch logs
	const logs = await db
		.select()
		.from(tables.requestLog)
		.where(and(...conditions))
		.orderBy(asc(tables.requestLog.timestamp))
		.limit(limit);

	// Get total count
	const [countResult] = await db
		.select({ count: sql<number>`count(*)` })
		.from(tables.requestLog)
		.where(and(...conditions));

	return c.json({
		logs: logs.map((log) => ({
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
			traceId: log.traceId,
		})),
		total: Number(countResult?.count ?? 0),
		limit,
	});
});
