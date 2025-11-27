import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { db } from "@ploy/db";
import { logger } from "@ploy/logger";

import type { ServerTypes } from "@/vars.js";

export const aiRoutes = new OpenAPIHono<ServerTypes>();

const LLM_GATEWAY_BASE_URL =
	process.env.LLM_GATEWAY_BASE_URL || "https://api.llmgateway.io";

aiRoutes.all("/*", async (c) => {
	const apiKey = process.env.LLM_GATEWAY_API_KEY;
	if (!apiKey) {
		throw new HTTPException(503, {
			message: "AI service not configured",
		});
	}

	const projectId = c.req.header("X-Ploy-Project-Id");
	const deploymentId = c.req.header("X-Ploy-Deployment-Id");

	let organizationId: string | null = null;
	if (projectId) {
		try {
			const project = await db.query.project.findFirst({
				where: { id: projectId },
			});
			organizationId = project?.organizationId ?? null;
		} catch (error) {
			logger.warn("Failed to lookup organization for AI request", {
				projectId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	} else {
		logger.warn("AI request without project ID - billing tracking unavailable");
	}

	const path = c.req.path.replace(/^\/ai/, "");
	const targetUrl = `${LLM_GATEWAY_BASE_URL}${path}`;

	const headers = new Headers();
	headers.set("Authorization", `Bearer ${apiKey}`);
	headers.set("Content-Type", "application/json");

	const requestBody = c.req.method !== "GET" ? await c.req.text() : undefined;

	console.log("AI proxy request", {
		organizationId,
		projectId,
		deploymentId,
		method: c.req.method,
		path,
		targetUrl,
	});

	try {
		const response = await fetch(targetUrl, {
			method: c.req.method,
			headers,
			body: requestBody,
		});

		const responseHeaders = new Headers();
		responseHeaders.set(
			"Content-Type",
			response.headers.get("Content-Type") || "application/json",
		);

		const responseBody = await response.text();

		console.log("AI proxy response", {
			organizationId,
			projectId,
			status: response.status,
			path,
		});

		return new Response(responseBody, {
			status: response.status,
			headers: responseHeaders,
		});
	} catch (error) {
		logger.error("AI proxy request failed", {
			organizationId,
			projectId,
			deploymentId,
			path,
			error: error instanceof Error ? error.message : String(error),
		});

		throw new HTTPException(502, {
			message: "Failed to proxy AI request",
		});
	}
});
