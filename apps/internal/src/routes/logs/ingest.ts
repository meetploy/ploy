import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { resolveDeployment } from "@/services/deployment-resolver.js";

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

	logger.info("Ingest request received", {
		url,
		hasLogs: !!event.logs,
		logCount: event.logs?.length || 0,
	});

	try {
		// Resolve deployment from URL
		const { projectId, deploymentId } = await resolveDeployment(url);

		logger.info("Deployment resolved", {
			url,
			projectId,
			deploymentId,
		});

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
			logger.error("HTTPException during log ingestion", {
				url,
				status: error.status,
				message: error.message,
			});
			throw error;
		}

		logger.error("Failed to ingest logs", {
			url,
			error: error instanceof Error ? error.message : String(error),
			stack: error instanceof Error ? error.stack : undefined,
		});

		throw new HTTPException(500, {
			message: "Failed to ingest logs",
		});
	}
});
