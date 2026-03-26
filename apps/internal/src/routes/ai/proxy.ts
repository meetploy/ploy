import { OpenAPIHono } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";

import { insertLiveLog } from "@meetploy/clickhouse";
import {
	db,
	deductOrganizationCredits,
	LiveLogKind,
	LiveLogLevel,
	OrganizationPlan,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { verifyAIToken } from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

export const aiRoutes = new OpenAPIHono<ServerTypes>();

const LLM_GATEWAY_BASE_URL =
	process.env.LLM_GATEWAY_BASE_URL ?? "https://api.llmgateway.io";
const LIVE_LOG_BASE_PRICE = new Decimal("0.00005");
const AI_RUN_PATH = "/run";

async function buildUpstreamRequest(params: {
	method: string;
	path: string;
	requestText: () => Promise<string>;
}): Promise<{ body: string | undefined; targetPath: string }> {
	const { method, path, requestText } = params;
	if (method === "GET" || method === "HEAD") {
		return {
			body: undefined,
			targetPath: path,
		};
	}

	if (path !== AI_RUN_PATH) {
		return {
			body: await requestText(),
			targetPath: path,
		};
	}

	const rawBody = await requestText();
	const parsedBody = rawBody === "" ? {} : (JSON.parse(rawBody) as unknown);
	if (
		parsedBody === null ||
		Array.isArray(parsedBody) ||
		typeof parsedBody !== "object"
	) {
		throw new HTTPException(400, {
			message: "AI.run() requests must use a JSON object body",
		});
	}

	return {
		body: JSON.stringify(parsedBody),
		targetPath: "/v1/chat/completions",
	};
}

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

	let projectId: string | undefined;
	let deploymentId: string | undefined;

	if (token) {
		try {
			const payload = await verifyAIToken(token);
			if (!payload) {
				throw new HTTPException(401, {
					message: "Invalid or expired token",
				});
			}
			projectId = payload.projectId;
			deploymentId = payload.deploymentId;
		} catch (error) {
			if (
				error instanceof Error &&
				error.message === "PLOY_AI_TOKEN_SECRET must be set in production"
			) {
				throw new HTTPException(503, {
					message: "AI token verification is not configured",
				});
			}

			throw error;
		}
	}

	let organizationId: string | null = null;
	let organizationPlan: string | null = null;
	if (projectId) {
		try {
			const project = await db.query.project.findFirst({
				where: { id: projectId },
				with: {
					organization: true,
				},
			});
			organizationId = project?.organizationId ?? null;
			organizationPlan = project?.organization?.plan ?? null;
		} catch (error) {
			logger.error("Failed to lookup organization for AI request", {
				projectId,
				error: error instanceof Error ? error.message : String(error),
			});
			throw new HTTPException(500, {
				message: "Failed to verify organization plan",
			});
		}
	} else {
		logger.warn("AI request without project ID - billing tracking unavailable");
	}

	// Require Pro plan to use AI service
	if (organizationPlan !== OrganizationPlan.PRO) {
		logger.info("AI request blocked - Pro plan required", {
			organizationId,
			projectId,
			plan: organizationPlan,
		});

		return c.json(
			{
				error: "Pro plan required",
				message:
					"AI service requires a Pro plan. Please upgrade to use this feature.",
			},
			403,
		);
	}

	const path = c.req.path.replace(/^\/ai/, "");
	const { body: requestBody, targetPath } = await buildUpstreamRequest({
		method: c.req.method,
		path,
		requestText: async () => await c.req.text(),
	});
	const targetUrl = `${LLM_GATEWAY_BASE_URL}${targetPath}`;

	const headers = new Headers();
	headers.set("Authorization", `Bearer ${apiKey}`);
	headers.set("Content-Type", "application/json");

	console.log("AI proxy request", {
		organizationId,
		projectId,
		deploymentId,
		method: c.req.method,
		path,
		targetPath,
		targetUrl,
	});

	try {
		const response = await fetch(targetUrl, {
			method: c.req.method,
			headers,
			body: requestBody,
		});

		console.log("AI proxy response", {
			organizationId,
			projectId,
			status: response.status,
			path,
		});

		// Create live log entry with AI cost if deployment ID is available
		if (deploymentId && response.ok) {
			try {
				const responseData = (await response.clone().json()) as Record<
					string,
					unknown
				>;
				const usage = responseData.usage as Record<string, unknown> | undefined;
				const aiCost = usage?.cost_usd_total as number | undefined;

				// Extract response metadata without the choices field for privacy
				const { choices: _choices, ...responseMetadata } = responseData;

				const totalPrice = LIVE_LOG_BASE_PRICE.plus(new Decimal(aiCost ?? 0));
				await insertLiveLog({
					id: crypto.randomUUID(),
					createdAt: new Date().toISOString(),
					deploymentId,
					projectId: projectId ?? null,
					organizationId,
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
						organizationId,
						projectId,
						hasUsageData: aiCost !== undefined,
						response: responseMetadata,
					},
					price: totalPrice.toNumber(),
					traceId: null,
					timestamp: new Date().toISOString(),
				});
				if (organizationId) {
					await deductOrganizationCredits(
						organizationId,
						totalPrice.toString(),
					);
				}

				logger.info("Created AI live log", {
					deploymentId,
					projectId,
					aiCost: aiCost ?? "none",
				});
			} catch (error) {
				logger.warn("Failed to create AI live log", {
					deploymentId,
					projectId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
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
