import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { and, db, desc, eq, tables } from "@ploy/db";

import type { ServerTypes } from "@/vars.js";

export const resolveRoutes = new OpenAPIHono<ServerTypes>();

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

resolveRoutes.openapi(resolveDeploymentRoute, async (c) => {
	const { url } = c.req.valid("query");

	// Check for branch format first (---) then SHA format (--)
	if (url.includes("---")) {
		// Branch-based lookup: baseurl---branch
		const parts = url.split("---");
		const baseUrl = parts[0]!;
		const branchName = parts[1]!;

		const [project] = await db
			.select()
			.from(tables.project)
			.where(eq(tables.project.deploymentUrl, baseUrl))
			.limit(1);

		if (!project) {
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		// Get the latest successful deployment on this branch
		const [deployment] = await db
			.select()
			.from(tables.deployment)
			.where(
				and(
					eq(tables.deployment.projectId, project.id),
					eq(tables.deployment.branch, branchName),
					eq(tables.deployment.status, "success"),
				),
			)
			.orderBy(desc(tables.deployment.createdAt))
			.limit(1);

		if (!deployment) {
			throw new HTTPException(404, {
				message: "No successful deployment found for this branch",
			});
		}

		return c.json({
			projectId: project.id,
			deploymentId: deployment.id,
		});
	} else if (url.includes("--")) {
		// SHA-based lookup: baseurl--sha (exact URL match)
		const result = await db
			.select({
				projectId: tables.project.id,
				deploymentId: tables.deployment.id,
			})
			.from(tables.deployment)
			.innerJoin(
				tables.project,
				eq(tables.deployment.projectId, tables.project.id),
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
			deploymentId: result[0]!.deploymentId,
		});
	} else {
		// Legacy format without --, try exact match
		const result = await db
			.select({
				projectId: tables.project.id,
				deploymentId: tables.deployment.id,
			})
			.from(tables.deployment)
			.innerJoin(
				tables.project,
				eq(tables.deployment.projectId, tables.project.id),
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
			deploymentId: result[0]!.deploymentId,
		});
	}
});
