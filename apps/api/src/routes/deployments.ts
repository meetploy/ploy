import { OpenAPIHono } from "@hono/zod-openapi";

import { and, db, desc, eq, tables } from "@doku/db";
import { logger } from "@doku/logger";

import type { ServerTypes } from "@/vars.js";

export const deployments = new OpenAPIHono<ServerTypes>();

deployments.get("/:deploymentId", async (c) => {
	const user = c.get("user");
	const deploymentId = c.req.param("deploymentId");

	try {
		const [deployment] = await db.query.deployment.findMany({
			where: { id: { eq: deploymentId } },
			with: {
				repository: true,
			},
			limit: 1,
		});

		if (!deployment || !deployment.repository) {
			return c.json({ error: "Deployment not found" }, 404);
		}

		// Verify user has access to this deployment's repository
		if (deployment.repository.userId !== user!.id) {
			return c.json({ error: "Unauthorized" }, 403);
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
	} catch (error) {
		logger.error(
			"Failed to fetch deployment",
			error instanceof Error ? error : new Error(String(error)),
		);
		return c.json({ error: "Internal server error" }, 500);
	}
});

deployments.get("/", async (c) => {
	const user = c.get("user");
	const repositoryId = c.req.query("repositoryId");
	const limitStr = c.req.query("limit") || "20";
	const offsetStr = c.req.query("offset") || "0";

	const limit = Math.min(parseInt(limitStr, 10), 100);
	const offset = parseInt(offsetStr, 10);

	try {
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

		const deployments = await deploymentsQuery;

		return c.json({
			deployments: deployments.map((d) => ({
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
			total: deployments.length,
			limit,
			offset,
		});
	} catch (error) {
		logger.error(
			"Failed to list deployments",
			error instanceof Error ? error : new Error(String(error)),
		);
		return c.json({ error: "Internal server error" }, 500);
	}
});
