import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db } from "@ploy/db";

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

		const project = await db.query.project.findFirst({
			where: { deploymentUrl: baseUrl },
		});

		if (!project) {
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		// Get the latest successful deployment on this branch
		const deployment = await db.query.deployment.findFirst({
			where: {
				projectId: project.id,
				branch: branchName,
				status: "success",
			},
			orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
		});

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
		const deployment = await db.query.deployment.findFirst({
			where: { url },
		});

		if (!deployment) {
			throw new HTTPException(404, {
				message: "Deployment or project not found",
			});
		}

		return c.json({
			projectId: deployment.projectId,
			deploymentId: deployment.id,
		});
	} else {
		// exact format; production deployment - get latest successful deployment
		const project = await db.query.project.findFirst({
			where: { deploymentUrl: url },
		});

		if (!project) {
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		// Get the latest successful deployment for this project
		const deployment = await db.query.deployment.findFirst({
			where: {
				projectId: project.id,
				status: "success",
			},
			orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
		});

		if (!deployment) {
			throw new HTTPException(404, {
				message: "No successful deployment found for this project",
			});
		}

		return c.json({
			projectId: project.id,
			deploymentId: deployment.id,
		});
	}
});
