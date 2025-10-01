import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { and, db, desc, eq, tables } from "@doku/db";
import { logger } from "@doku/logger";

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
]);

const deploymentRepositorySchema = z.object({
	id: z.string(),
	name: z.string(),
	fullName: z.string(),
});

const deploymentSchema = z.object({
	id: z.string(),
	repositoryId: z.string(),
	commitSha: z.string(),
	status: deploymentStatusSchema,
	errorMessage: z.string().nullable(),
	filesProcessed: z.number(),
	uploadedFiles: z.number(),
	baseUrl: z.string().nullable(),
	buildLogs: z.string().nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
	startedAt: z.string().nullable(),
	completedAt: z.string().nullable(),
	repository: deploymentRepositorySchema,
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
			repositoryId: z.string().optional(),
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

// Route handlers
deployments.openapi(getDeploymentRoute, async (c) => {
	const user = c.get("user");
	const { deploymentId } = c.req.valid("param");

	const [deployment] = await db.query.deployment.findMany({
		where: { id: { eq: deploymentId } },
		with: {
			repository: true,
		},
		limit: 1,
	});

	if (!deployment || !deployment.repository) {
		throw new HTTPException(404, { message: "Deployment not found" });
	}

	// Verify user has access to this deployment's repository
	if (deployment.repository.userId !== user!.id) {
		throw new HTTPException(403, { message: "Unauthorized" });
	}

	return c.json({
		deployment: {
			id: deployment.id,
			repositoryId: deployment.repositoryId,
			commitSha: deployment.commitSha,
			status: deployment.status,
			errorMessage: deployment.errorMessage,
			filesProcessed: deployment.filesProcessed,
			uploadedFiles: deployment.uploadedFiles,
			baseUrl: deployment.baseUrl,
			buildLogs: deployment.buildLogs,
			createdAt: deployment.createdAt.toISOString(),
			updatedAt: deployment.updatedAt.toISOString(),
			startedAt: deployment.startedAt?.toISOString() || null,
			completedAt: deployment.completedAt?.toISOString() || null,
			repository: {
				id: deployment.repository.id,
				name: deployment.repository.name,
				fullName: deployment.repository.fullName,
			},
		},
	});
});

deployments.openapi(listDeploymentsRoute, async (c) => {
	const user = c.get("user");
	const { repositoryId, limit: limitStr, offset: offsetStr } = c.req.valid("query");

	const limit = Math.min(parseInt(limitStr || "20", 10), 100);
	const offset = parseInt(offsetStr || "0", 10);

	// Get user's repositories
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

	// Build where condition
	const whereConditions = repositoryId
		? and(
				eq(tables.deployment.repositoryId, repositoryId),
				// Verify user owns this repository
				eq(tables.repository.userId, user!.id),
			)
		: eq(tables.repository.userId, user!.id);

	const deploymentsQuery = db
		.select({
			deployment: tables.deployment,
			repository: tables.repository,
		})
		.from(tables.deployment)
		.innerJoin(
			tables.repository,
			eq(tables.deployment.repositoryId, tables.repository.id),
		)
		.where(whereConditions)
		.orderBy(desc(tables.deployment.createdAt))
		.limit(limit)
		.offset(offset);

	const deploymentsResult = await deploymentsQuery;

	return c.json({
		deployments: deploymentsResult.map((d) => ({
			id: d.deployment.id,
			repositoryId: d.deployment.repositoryId,
			commitSha: d.deployment.commitSha,
			status: d.deployment.status,
			errorMessage: d.deployment.errorMessage,
			filesProcessed: d.deployment.filesProcessed,
			uploadedFiles: d.deployment.uploadedFiles,
			baseUrl: d.deployment.baseUrl,
			buildLogs: d.deployment.buildLogs,
			createdAt: d.deployment.createdAt.toISOString(),
			updatedAt: d.deployment.updatedAt.toISOString(),
			startedAt: d.deployment.startedAt?.toISOString() || null,
			completedAt: d.deployment.completedAt?.toISOString() || null,
			repository: {
				id: d.repository.id,
				name: d.repository.name,
				fullName: d.repository.fullName,
			},
		})),
		total: deploymentsResult.length,
		limit,
		offset,
	});
});
