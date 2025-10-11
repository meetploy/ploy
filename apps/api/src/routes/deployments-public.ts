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
