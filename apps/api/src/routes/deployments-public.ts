import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db, eq, tables } from "@doku/db";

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
					}),
				},
			},
			description: "Project ID resolved from deployment URL",
		},
	},
});

deploymentsPublic.openapi(resolveDeploymentRoute, async (c) => {
	const { url } = c.req.valid("query");

	const result = await db
		.select({
			projectId: tables.project.id,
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
		.where(eq(tables.deployment.url, url))
		.limit(1);

	if (result.length === 0) {
		throw new HTTPException(404, {
			message: "Deployment or project not found",
		});
	}

	return c.json({
		projectId: result[0]!.projectId,
	});
});
