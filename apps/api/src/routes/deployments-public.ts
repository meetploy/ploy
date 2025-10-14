import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { and, db, desc, eq, tables } from "@ploy/db";

import type { ServerTypes } from "@/vars.js";

export const deploymentsPublic = new OpenAPIHono<ServerTypes>();

const resolveDeploymentRoute = createRoute({
	method: "get",
	path: "/resolve",
	request: {
		query: z.object({
			url: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						projectId: z.string(),
						deploymentId: z.string(),
					}),
				},
			},
			description: "Project ID and deployment ID resolved from deployment URL",
		},
	},
});

deploymentsPublic.openapi(resolveDeploymentRoute, async (c) => {
	const { url } = c.req.valid("query");

	// First, try to match against project deployment URLs
	const projectResult = await db
		.select({
			projectId: tables.project.id,
			repositoryId: tables.project.repositoryId,
		})
		.from(tables.project)
		.where(eq(tables.project.deploymentUrl, url))
		.limit(1);

	if (projectResult.length > 0) {
		const project = projectResult[0]!;

		// Find the latest successful deployment for this project
		const latestDeployment = await db
			.select({
				deploymentId: tables.deployment.id,
			})
			.from(tables.deployment)
			.where(
				and(
					eq(tables.deployment.repositoryId, project.repositoryId!),
					eq(tables.deployment.status, "success"),
				),
			)
			.orderBy(desc(tables.deployment.createdAt))
			.limit(1);

		if (latestDeployment.length === 0) {
			throw new HTTPException(404, {
				message: "No successful deployments found for this project",
			});
		}

		return c.json({
			projectId: project.projectId,
			deploymentId: latestDeployment[0]!.deploymentId,
		});
	}

	// Fall back to matching specific deployment URLs
	const result = await db
		.select({
			projectId: tables.project.id,
			deploymentId: tables.deployment.id,
		})
		.from(tables.deployment)
		.innerJoin(
			tables.repository,
			eq(tables.deployment.repositoryId, tables.repository.id),
		)
		.innerJoin(
			tables.project,
			eq(tables.repository.id, tables.project.repositoryId),
		)
		.where(
			and(
				eq(tables.deployment.url, url),
				eq(tables.deployment.status, "success"),
			),
		)
		.orderBy(desc(tables.deployment.createdAt))
		.limit(1);

	if (result.length === 0) {
		throw new HTTPException(404, {
			message: "Deployment or project not found",
		});
	}

	return c.json({
		projectId: result[0]!.projectId,
		deploymentId: result[0]!.deploymentId,
	});
});
