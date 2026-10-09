// eslint-disable-next-line import/order
import "dotenv/config";

import { swaggerUI } from "@hono/swagger-ui";
import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db } from "@meetploy/db";
import {
	createHonoRequestLogger,
	createDiagnosticMiddleware,
	setDiagnosticOrganization,
	setDiagnosticDependency,
	createRequestObservabilityMiddleware,
	createTracingMiddleware,
} from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import { HealthChecker } from "@meetploy/shared";

import { redisClient } from "./redis.js";
import { aiRoutes } from "./routes/ai/proxy.js";
import { authRoutes } from "./routes/auth/index.js";
import { caddyRoutes } from "./routes/caddy/verify.js";
import { resolveRoutes } from "./routes/deployment-resolver/resolve.js";
import { logsRoutes } from "./routes/logs/ingest.js";
import { requestsRoutes } from "./routes/requests/ingest.js";

import type { ServerTypes } from "./vars.js";

export const config = {
	servers: [
		{
			url: "http://localhost:4003",
		},
	],
	openapi: "3.0.0",
	info: {
		version: "1.0.0",
		title: "Internal API",
	},
};

export const app = new OpenAPIHono<ServerTypes>();

const honoRequestLogger = createHonoRequestLogger({
	service: "internal",
});

app.use("*", createDiagnosticMiddleware("internal"));
const tracingMiddleware = createTracingMiddleware({
	serviceName: "ploy-internal",
	ignoredPaths: ["/livez", "/readyz"],
});

app.use("*", tracingMiddleware);
app.use("*", createRequestObservabilityMiddleware());
app.use("*", honoRequestLogger);

app.use(
	"*",
	cors({
		origin: "*",
		allowHeaders: ["Content-Type", "Authorization", "Cache-Control"],
		allowMethods: ["POST", "GET", "OPTIONS"],
		exposeHeaders: ["Content-Length", "Server-Timing"],
		maxAge: 600,
		credentials: false,
	}),
);

app.onError((error, c) => {
	if (error instanceof HTTPException) {
		const status = error.status;

		if (status >= 500) {
			logger.error("HTTPException", {
				request_id: c.get("requestId"),
				err: error,
			});
		}

		return c.json(
			{
				error: true,
				status,
				message: error.message || "An error occurred",
				...(error.res ? { details: error.res } : {}),
			},
			status,
		);
	}

	logger.error("Unhandled error", {
		request_id: c.get("requestId"),
		err: error instanceof Error ? error : new Error(String(error)),
	});
	return c.json(
		{
			error: true,
			status: 500,
			message: "Internal Server Error",
		},
		500,
	);
});

// Automated probes must not consume dependency pools or restart the process
// during a shared database outage. The root route remains the deep health check.
app.get("/livez", (c) => c.json({ status: "ok" }));
app.get("/readyz", (c) => c.json({ status: "ok" }));

const root = createRoute({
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
							health: z.object({
								status: z.string(),
								redis: z.object({
									connected: z.boolean(),
									error: z.string().optional(),
								}),
								database: z.object({
									connected: z.boolean(),
									error: z.string().optional(),
								}),
							}),
						})
						.openapi({}),
				},
			},
			description: "Health check response.",
		},
		503: {
			content: {
				"application/json": {
					schema: z
						.object({
							message: z.string(),
							version: z.string(),
							health: z.object({
								status: z.string(),
								redis: z.object({
									connected: z.boolean(),
									error: z.string().optional(),
								}),
								database: z.object({
									connected: z.boolean(),
									error: z.string().optional(),
								}),
							}),
						})
						.openapi({}),
				},
			},
			description: "Service unavailable - database connection failed.",
		},
	},
});

app.openapi(root, async (c) => {
	const TIMEOUT_MS = Number(process.env.TIMEOUT_MS) || 5000;

	const healthChecker = new HealthChecker({
		redisClient,
		db,
		logger,
	});

	const health = await healthChecker.performHealthChecks({
		timeoutMs: TIMEOUT_MS,
	});

	if (health.database.connected && !health.redis.connected) {
		return c.json(
			{
				message: "OK - Redis degraded",
				version: process.env.APP_VERSION ?? "v0.0.0-unknown",
				health: {
					...health,
					status: "ok" as const,
				},
			},
			200,
		);
	}

	const { response, statusCode } = healthChecker.createHealthResponse(health);

	return c.json(response, statusCode as 200 | 503);
});

app.all("/runtime/:projectId/:deploymentId/auth/:authPath", async (c) => {
	const projectId = c.req.param("projectId");
	const deploymentId = c.req.param("deploymentId");
	const deployment = await db.query.deployment.findFirst({
		where: { id: deploymentId, projectId },
		columns: { id: true },
		with: { project: { columns: { organizationId: true } } },
	});
	if (!deployment?.project) {
		throw new HTTPException(404, { message: "Deployment not found" });
	}

	setDiagnosticOrganization(c, deployment.project.organizationId);
	const binding = await db.query.projectAuthBinding.findFirst({
		where: { projectId },
		columns: { databaseId: true, jwtSecret: true },
	});
	if (!binding) {
		throw new HTTPException(404, { message: "Auth binding not found" });
	}

	const url = new URL(c.req.url);
	url.pathname = `/auth/${c.req.param("authPath")}`;
	const headers = new Headers(c.req.raw.headers);
	headers.set("X-Ploy-Auth-DB", binding.databaseId);
	headers.set("X-Ploy-Auth-Secret", binding.jwtSecret);
	headers.delete("Content-Length");

	const body =
		c.req.method === "GET" || c.req.method === "HEAD"
			? undefined
			: await c.req.arrayBuffer();
	const response = await app.fetch(
		new Request(url, {
			method: c.req.method,
			headers,
			body,
		}),
	);
	if (response.headers.get("X-Ploy-Dependency") === "db") {
		setDiagnosticDependency(c, "db", response.headers.get("X-Ploy-Error-Code"));
	}
	return response;
});

app.route("/", caddyRoutes);
app.route("/ai", aiRoutes);
app.route("/auth", authRoutes);
app.route("/deployment-resolver", resolveRoutes);
app.route("/logs", logsRoutes);
app.route("/requests", requestsRoutes);

app.doc("/json", config);

app.get("/docs", swaggerUI({ url: "./json" }));
