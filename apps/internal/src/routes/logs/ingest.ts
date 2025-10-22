import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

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

	logger.info("Log ingested", {
		url,
		event,
	});

	// TODO: Store logs in database or send to logging service

	return c.json({ success: true });
});
