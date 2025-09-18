// eslint-disable-next-line import/order
import "dotenv/config";

import { swaggerUI } from "@hono/swagger-ui";
import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { db } from "@doku/db";
import { auth } from "@doku/auth";

import repositoriesRoutes from "./routes/repositories.js";

export const config = {
	servers: [
		{
			url: "http://localhost:4002",
		},
	],
	openapi: "3.0.0",
	info: {
		version: "1.0.0",
		title: "Doku API",
		description: "API for Doku documentation platform",
	},
};

export const app = new OpenAPIHono();

app.use(
	"*",
	cors({
		origin: process.env.UI_URL || "http://localhost:3002",
		allowHeaders: ["Content-Type", "Authorization", "Cache-Control"],
		allowMethods: ["POST", "GET", "OPTIONS", "PUT", "PATCH", "DELETE"],
		exposeHeaders: ["Content-Length"],
		maxAge: 600,
		credentials: true,
	}),
);

app.onError((error, c) => {
	if (error instanceof HTTPException) {
		const status = error.status;

		if (status >= 500) {
			console.error("HTTPException", error);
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

	console.error("Unhandled error", error);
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
	path: "/health",
	summary: "Health check",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						status: z.string(),
						timestamp: z.string(),
						database: z.object({
							connected: z.boolean(),
						}),
					}),
				},
			},
			description: "Health check response",
		},
	},
});

app.openapi(healthRoute, async (c) => {
	let databaseConnected = false;

	try {
		await db().query.user.findFirst({});
		databaseConnected = true;
	} catch (error) {
		console.error("Database health check failed:", error);
	}

	return c.json({
		status: databaseConnected ? "healthy" : "unhealthy",
		timestamp: new Date().toISOString(),
		database: {
			connected: databaseConnected,
		},
	});
});

// Better Auth routes
app.all("/api/auth/*", (c) => auth.handler(c.req.raw));

// API routes
app.route("/api", repositoriesRoutes);

// OpenAPI documentation
app.doc("/api/openapi.json", config);
app.get("/api/docs", swaggerUI({ url: "/api/openapi.json" }));

export default app;