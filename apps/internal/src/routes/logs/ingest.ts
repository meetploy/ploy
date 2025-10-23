import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db, liveLog } from "@ploy/db";
import { logger } from "@ploy/logger";

export const logsRoutes = new OpenAPIHono();

const ingestRoute = createRoute({
	method: "post",
	path: "/ingest",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						url: z.string(),
						event: z.any(),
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
			description: "Log ingestion successful",
		},
	},
});

logsRoutes.openapi(ingestRoute, async (c) => {
	const { url, event } = c.req.valid("json");

	// Extract hostname from URL
	const parsedUrl = new URL(url);
	const hostname = parsedUrl.hostname;

	// Resolve deployment using the same logic as deployment resolver
	let deploymentId: string;
	let projectId: string;

	try {
		// Check for branch format first (---) then SHA format (--)
		if (hostname.includes("---")) {
			// Branch-based lookup: baseurl---branch
			const parts = hostname.split("---");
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

			projectId = project.id;
			deploymentId = deployment.id;
		} else if (hostname.includes("--")) {
			// SHA-based lookup: baseurl--sha (exact URL match)
			const deployment = await db.query.deployment.findFirst({
				where: { url: hostname },
			});

			if (!deployment) {
				throw new HTTPException(404, {
					message: "Deployment not found",
				});
			}

			projectId = deployment.projectId;
			deploymentId = deployment.id;
		} else {
			// exact format; production deployment - get latest successful deployment
			const project = await db.query.project.findFirst({
				where: { deploymentUrl: hostname },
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

			projectId = project.id;
			deploymentId = deployment.id;
		}

		// Store logs in live_log table
		if (event.logs && Array.isArray(event.logs)) {
			for (const log of event.logs) {
				await db.insert(liveLog).values({
					deploymentId,
					requestUrl: url,
					level: log.level || "log",
					message: log.message,
					traceEvent: event,
					timestamp: log.timestamp ? new Date(log.timestamp) : new Date(),
				});
			}
		}

		logger.info("Logs ingested successfully", {
			url,
			projectId,
			deploymentId,
			logCount: event.logs?.length || 0,
		});

		return c.json({ success: true });
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}

		logger.error("Failed to ingest logs", {
			url,
			error,
		});

		throw new HTTPException(500, {
			message: "Failed to ingest logs",
		});
	}
});
