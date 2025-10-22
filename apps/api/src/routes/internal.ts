import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import { db, tables } from "@ploy/db";

import type { ServerTypes } from "@/vars.js";

export const internal = new OpenAPIHono<ServerTypes>();

const deploymentResolverRoute = createRoute({
	method: "get",
	path: "/deployment-resolver/resolve",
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
			description: "Resolved deployment",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.string(),
					}),
				},
			},
			description: "Deployment not found",
		},
	},
});

const liveLogsInsertRoute = createRoute({
	method: "post",
	path: "/live-logs",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						deploymentId: z.string(),
						level: z.number(),
						message: z.string(),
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
						success: z.boolean(),
					}),
				},
			},
			description: "Log inserted",
		},
	},
});

internal.openapi(deploymentResolverRoute, async (c) => {
	const { url: subdomain } = c.req.valid("query");

	const [project] = await db.query.project.findMany({
		where: { deploymentUrl: { eq: subdomain } },
		with: {
			deployments: {
				orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
				limit: 1,
			},
		},
		limit: 1,
	});

	if (!project || !project.deployments || project.deployments.length === 0) {
		return c.json({ error: "Deployment not found" }, 404);
	}

	const latestDeployment = project.deployments[0];

	return c.json(
		{
			projectId: project.id,
			deploymentId: latestDeployment!.id,
		},
		200,
	);
});

internal.openapi(liveLogsInsertRoute, async (c) => {
	const { deploymentId, level, message } = c.req.valid("json");

	await db.insert(tables.liveLogs).values({
		deploymentId,
		level,
		message,
	});

	return c.json({ success: true });
});

export default internal;
