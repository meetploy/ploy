import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import {
	db,
	LiveLogKind,
	LiveLogLevel,
	OrganizationPlan,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { ServerTypes } from "@/vars.js";

export const aiRoutes = new OpenAPIHono<ServerTypes>();

const LLM_GATEWAY_BASE_URL =
	process.env.LLM_GATEWAY_BASE_URL ?? "https://api.llmgateway.io";

const SECRET_KEY = "ploy-ai-token-secret-key-change-in-production";

interface TokenPayload {
	projectId: string;
	deploymentId: string;
	exp: number;
}

// URL-safe base64 decode
function base64UrlDecode(str: string): string {
	// Add back padding
	const padded = str + "=".repeat((4 - (str.length % 4)) % 4);
	return atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
}

async function verifyToken(token: string): Promise<TokenPayload | null> {
	try {
		const [payloadB64, signatureB64] = token.split(".");
		if (!payloadB64 || !signatureB64) {
			return null;
		}

		const encoder = new TextEncoder();
		const key = await crypto.subtle.importKey(
			"raw",
			encoder.encode(SECRET_KEY),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["verify"],
		);

		const signatureBytes = Uint8Array.from(base64UrlDecode(signatureB64), (c) =>
			c.charCodeAt(0),
		);

		const isValid = await crypto.subtle.verify(
			"HMAC",
			key,
			signatureBytes,
			encoder.encode(payloadB64),
		);

		if (!isValid) {
			return null;
		}

		const payloadStr = base64UrlDecode(payloadB64);
		const payload = JSON.parse(payloadStr) as TokenPayload;

		if (payload.exp < Date.now()) {
			return null;
		}

		return payload;
	} catch {
		return null;
	}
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
		const payload = await verifyToken(token);
		if (!payload) {
			throw new HTTPException(401, {
				message: "Invalid or expired token",
			});
		}
		projectId = payload.projectId;
		deploymentId = payload.deploymentId;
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
			response.headers.get("Content-Type") ?? "application/json",
		);

		const responseBody = await response.text();

		console.log("AI proxy response", {
			organizationId,
			projectId,
			status: response.status,
			path,
		});

		// Create live log entry with AI cost if deployment ID is available
		if (deploymentId && response.ok) {
			try {
				const responseData = JSON.parse(responseBody) as Record<
					string,
					unknown
				>;
				const usage = responseData.usage as Record<string, unknown> | undefined;
				const aiCost = usage?.cost_usd_total as number | undefined;

				// Extract response metadata without the choices field for privacy
				const { choices: _choices, ...responseMetadata } = responseData;

				await db.insert(tables.liveLog).values({
					deploymentId,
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
					price: aiCost !== undefined ? String(aiCost) : null,
				});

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
