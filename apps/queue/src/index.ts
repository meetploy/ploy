import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db } from "@ploy/db";
import { logger } from "@ploy/logger";

import { queueRoutes } from "./routes/queue.js";
import { workflowRoutes } from "./routes/workflow.js";

import type { ServerTypes } from "./types.js";

export const config = {
	servers: [
		{
			url: "http://localhost:4005",
		},
	],
	openapi: "3.0.0",
	info: {
		version: "1.0.0",
		title: "Queue Service API",
	},
};

export const app = new OpenAPIHono<ServerTypes>();

app.use(
	"*",
	cors({
		origin: "*",
		allowHeaders: ["Content-Type", "Authorization", "X-Project-Id"],
		allowMethods: ["POST", "GET", "OPTIONS", "DELETE"],
		exposeHeaders: ["Content-Length"],
		maxAge: 600,
		credentials: false,
	}),
);

app.onError((error, c) => {
	if (error instanceof HTTPException) {
		const status = error.status;

		if (status >= 500) {
			logger.error("HTTPException", error);
		}

		return c.json(
			{
				error: true,
				status,
				message: error.message || "An error occurred",
			},
			status,
		);
	}

	logger.error(
		"Unhandled error",
		error instanceof Error ? error : new Error(String(error)),
	);
	return c.json(
		{
			error: true,
			status: 500,
			message: "Internal Server Error",
		},
		500,
	);
});

const healthRoute = createRoute({
	method: "get",
	path: "/",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							message: z.string(),
							version: z.string(),
							status: z.string(),
						})
						.openapi({}),
				},
			},
			description: "Health check response.",
		},
	},
});

app.openapi(healthRoute, async (c) => {
	try {
		await db.execute("SELECT 1");
	} catch {
		throw new HTTPException(503, { message: "Database unhealthy" });
	}

	return c.json({
		message: "Queue Service",
		version: "1.0.0",
		status: "healthy",
	});
});

app.route("/queue", queueRoutes);
app.route("/workflow", workflowRoutes);

app.doc("/json", config);

export { MessageProcessor } from "./services/message-processor.js";
export { WorkflowEngine } from "./services/workflow-engine.js";
