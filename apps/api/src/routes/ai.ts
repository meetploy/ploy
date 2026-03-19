import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import {
	db,
	LiveLogKind,
	LiveLogLevel,
	OrganizationPlan,
	ProjectStatus,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { verifyAIToken } from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

export const aiRoutes = new OpenAPIHono<ServerTypes>();

const LLM_GATEWAY_BASE_URL =
	process.env.LLM_GATEWAY_BASE_URL ?? "https://api.llmgateway.io";

aiRoutes.all("/*", async (c) => {
	const apiKey = process.env.LLM_GATEWAY_API_KEY;
	if (!apiKey) {
		throw new HTTPException(503, {
			message: "AI service not configured",
		});
	}

	const url = new URL(c.req.url);
	const token =
		url.searchParams.get("token") ??
		c.req.header("Authorization")?.replace("Bearer ", "");

	if (!token) {
		throw new HTTPException(401, {
			message: "Missing AI token",
		});
	}

	const payload = await verifyAIToken(token);
	if (!payload) {
		throw new HTTPException(401, {
			message: "Invalid or expired token",
		});
	}

	const project = await db.query.project.findFirst({
		where: { id: payload.projectId },
		with: { organization: true },
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	if (project.organization?.plan !== OrganizationPlan.PRO) {
		logger.info("AI request blocked - Pro plan required", {
			organizationId: project.organizationId,
			projectId: project.id,
			plan: project.organization?.plan,
		});

		return c.json(
			{
				error: "Pro plan required",
				message:
					"AI service requires a Pro plan. Please upgrade to use this feature.",
				upgrade_url: "http://upgrade-to-ploy-pro-to-use",
			},
			403,
		);
	}

	const path = c.req.path.replace(/^\/ai/, "");
	const targetUrl = `${LLM_GATEWAY_BASE_URL}${path}`;
	const headers = new Headers();
	headers.set("Authorization", `Bearer ${apiKey}`);
	headers.set("Content-Type", "application/json");

	const requestBody = c.req.method !== "GET" ? await c.req.text() : undefined;

	logger.info("Dev AI proxy request", {
		projectId: project.id,
		deploymentId: payload.deploymentId,
		method: c.req.method,
		path,
	});

	const response = await fetch(targetUrl, {
		method: c.req.method,
		headers,
		body: requestBody,
	});

	const responseHeaders = new Headers();
	responseHeaders.set(
		"Content-Type",
		response.headers.get("Content-Type") ?? "application/json",
	);

	const responseBody = await response.text();

	if (payload.deploymentId && response.ok) {
		try {
			const responseData = JSON.parse(responseBody) as Record<string, unknown>;
			const usage = responseData.usage as Record<string, unknown> | undefined;
			const aiCost = usage?.cost_usd_total as number | undefined;
			const { choices: _choices, ...responseMetadata } = responseData;

			await db.insert(tables.liveLog).values({
				deploymentId: payload.deploymentId,
				requestUrl: c.req.url,
				level: LiveLogLevel.INFO,
				kind: LiveLogKind.AI,
				message: {
					type: "ai-request",
					method: c.req.method,
					path,
					status: response.status,
				},
				metadata: {
					organizationId: project.organizationId,
					projectId: project.id,
					hasUsageData: aiCost !== undefined,
					response: responseMetadata,
				},
				price: aiCost !== undefined ? String(aiCost) : null,
			});
		} catch (error) {
			logger.warn("Failed to create AI live log", {
				deploymentId: payload.deploymentId,
				projectId: project.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	return new Response(responseBody, {
		status: response.status,
		headers: responseHeaders,
	});
});
