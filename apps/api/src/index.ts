// eslint-disable-next-line import/order
import "dotenv/config";

import { swaggerUI } from "@hono/swagger-ui";
import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { db } from "@meetploy/db";
import { EmailError } from "@meetploy/email";
import {
	createHonoRequestLogger,
	createPlatformMetricsMiddleware,
} from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import { HealthChecker } from "@meetploy/shared";

import { redisClient } from "./auth/config.js";
import { authHandler } from "./auth/handler.js";
import { requestPerformanceMiddleware } from "./middleware/performance.js";
import { tracingMiddleware } from "./middleware/tracing.js";
import { aiRoutes } from "./routes/ai.js";
import { beacon } from "./routes/beacon.js";
import { emailEvents } from "./routes/email-events.js";
import { githubWebhook } from "./routes/github-webhook.js";
import { routes } from "./routes/index.js";
import { invitationsPublic } from "./routes/invitations-public.js";
import { inviteCodesPublic } from "./routes/invite-codes-public.js";
import { localGit } from "./routes/local-git.js";
import { oauth } from "./routes/oauth.js";
import { productAnalyticsRevenueIngest } from "./routes/product-analytics-revenue.js";
import { productAnalyticsIngest } from "./routes/product-analytics.js";
import { storageWebhook } from "./routes/storage-webhook.js";
import { whitelistPublic } from "./routes/whitelist-public.js";

import type { ServerTypes } from "./vars.js";

export const config = {
	servers: [
		{
			url: "http://localhost:4002",
		},
	],
	openapi: "3.0.0",
	info: {
		version: "1.0.0",
		title: "My API",
	},
};

export const app = new OpenAPIHono<ServerTypes>();

app.use("*", createPlatformMetricsMiddleware());
app.route("/v1/product-analytics", productAnalyticsIngest);

const honoRequestLogger = createHonoRequestLogger({ service: "api" });

// Keep tracing active for downstream handlers
app.use("*", tracingMiddleware);
app.use("*", requestPerformanceMiddleware);
app.use("*", honoRequestLogger);

app.use(
	"*",
	cors({
		// The admin dashboard (ee/apps/admin) runs on its own origin and calls the
		// API straight from the browser, so it needs to be allowed alongside the UI.
		// Exact ORIGIN_URLS entries cover extra UI hosts (e.g. ui.meetploy.com).
		origin: [
			process.env.UI_URL ?? "http://localhost:3002",
			process.env.ADMIN_URL ?? "http://localhost:3006",
			...(process.env.ORIGIN_URLS ?? "")
				.split(",")
				.map((origin) => origin.trim())
				.filter((origin) => origin !== "" && !origin.includes("*")),
		],
		allowHeaders: ["Content-Type", "Authorization", "Cache-Control"],
		allowMethods: ["POST", "GET", "OPTIONS", "PUT", "PATCH", "DELETE"],
		exposeHeaders: ["Content-Length", "Server-Timing"],
		maxAge: 600,
		credentials: true,
	}),
);

app.onError((error, c) => {
	if (error instanceof EmailError) {
		const status = error.status as 400 | 403 | 409 | 422 | 429 | 502;
		if (status >= 500) {
			logger.error("EmailError", error);
		}
		return c.json(
			{ error: true, status, code: error.code, message: error.message },
			status,
		);
	}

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
				...(error.res ? { details: error.res } : {}),
			},
			status,
		);
	}

	// For any other errors (non-HTTPException), return 500 Internal Server Error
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
								database: z.object({
									connected: z.boolean(),
									error: z.string().optional(),
								}),
								redis: z.object({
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
								database: z.object({
									connected: z.boolean(),
									error: z.string().optional(),
								}),
								redis: z.object({
									connected: z.boolean(),
									error: z.string().optional(),
								}),
							}),
						})
						.openapi({}),
				},
			},
			description: "Service unavailable - Redis or database connection failed.",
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

	const { response, statusCode } = healthChecker.createHealthResponse(health);

	return c.json(response, statusCode as 200 | 503);
});

app.route("/github", githubWebhook);
app.route("/storage", storageWebhook);
app.route("/email", emailEvents);
app.route("/git", localGit);

app.route("/", beacon);

app.route("/invite-codes", inviteCodesPublic);

app.route("/invitations", invitationsPublic);

app.route("/whitelist", whitelistPublic);

app.route("/oauth", oauth);
app.route("/ai", aiRoutes);
app.route("/v1/product-analytics/revenue", productAnalyticsRevenueIngest);

app.doc("/json", config);

app.get("/docs", swaggerUI({ url: "./json" }));

app.route("/", authHandler);

app.route("/", routes);
