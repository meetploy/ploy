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
	ProjectStatus,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { verifyAIToken } from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

export const aiRoutes = new OpenAPIHono<ServerTypes>();
const LIVE_LOG_BASE_PRICE = new Decimal("0.00005");

const LLM_GATEWAY_BASE_URL =
	process.env.LLM_GATEWAY_BASE_URL ?? "https://api.llmgateway.io";
const HOP_BY_HOP_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);
const AI_RUN_PATH = "/run";

function getAIToken(request: Request): string | null {
	const authHeader = request.headers.get("Authorization");
	if (authHeader?.startsWith("Bearer ")) {
		return authHeader.slice("Bearer ".length).trim();
	}

	if (process.env.NODE_ENV === "development") {
		return new URL(request.url).searchParams.get("token");
	}

	return null;
}

function buildProxyHeaders(
	sourceHeaders: Headers,
	targetUrl: URL,
	apiKey: string,
): Headers {
	const headers = new Headers();

	for (const [key, value] of sourceHeaders.entries()) {
		const lowerKey = key.toLowerCase();
		if (lowerKey === "authorization") {
			continue;
		}
		if (HOP_BY_HOP_HEADERS.has(lowerKey)) {
			continue;
		}

		headers.set(key, value);
	}

	headers.set("authorization", `Bearer ${apiKey}`);
	headers.set("host", targetUrl.host);
	return headers;
}

async function buildUpstreamRequest(params: {
	request: Request;
	path: string;
}): Promise<{ body: BodyInit | undefined; targetPath: string }> {
	const { request, path } = params;
	const method = request.method;
	if (method === "GET" || method === "HEAD") {
		return {
			body: undefined,
			targetPath: path,
		};
	}

	if (path !== AI_RUN_PATH) {
		return {
			body: request.body ?? undefined,
			targetPath: path,
		};
	}

	const rawBody = await request.text();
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

async function createAILog(
	project: NonNullable<Awaited<ReturnType<typeof db.query.project.findFirst>>>,
	payload: Awaited<ReturnType<typeof verifyAIToken>>,
	requestUrl: string,
	method: string,
	path: string,
	response: Response,
): Promise<void> {
	if (!payload?.deploymentId || !response.ok) {
		return;
	}

	const contentType = response.headers.get("content-type") ?? "";
	if (contentType.includes("text/event-stream")) {
		return;
	}

	try {
		const responseData = (await response.clone().json()) as Record<
			string,
			unknown
		>;
		const usage = responseData.usage as Record<string, unknown> | undefined;
		const aiCost = usage?.cost_usd_total as number | undefined;
		const { choices: _choices, ...responseMetadata } = responseData;

		const totalPrice = LIVE_LOG_BASE_PRICE.plus(new Decimal(aiCost ?? 0));
		await insertLiveLog({
			id: crypto.randomUUID(),
			createdAt: new Date().toISOString(),
			deploymentId: payload.deploymentId,
			projectId: project.id,
			organizationId: project.organizationId,
			requestUrl,
			level: LiveLogLevel.INFO,
			kind: LiveLogKind.AI,
			message: {
				type: "ai-request",
				method,
				path,
				status: response.status,
			},
			metadata: {
				organizationId: project.organizationId,
				projectId: project.id,
				hasUsageData: aiCost !== undefined,
				response: responseMetadata,
			},
			price: totalPrice.toNumber(),
			traceId: null,
			timestamp: new Date().toISOString(),
		});
		await deductOrganizationCredits(
			project.organizationId,
			totalPrice.toString(),
		);
	} catch (error) {
		logger.warn("Failed to create AI live log", {
			deploymentId: payload.deploymentId,
			projectId: project.id,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

aiRoutes.all("/*", async (c) => {
	const apiKey = process.env.LLM_GATEWAY_API_KEY;
	if (!apiKey) {
		throw new HTTPException(503, {
			message: "AI service not configured",
		});
	}

	const token = getAIToken(c.req.raw);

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

	if (!project.ai) {
		throw new HTTPException(403, {
			message: "AI is not enabled for this project",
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
			},
			403,
		);
	}

	const path = c.req.path.replace(/^\/ai/, "");
	const { body: requestBody, targetPath } = await buildUpstreamRequest({
		request: c.req.raw,
		path,
	});
	const targetUrl = new URL(`${LLM_GATEWAY_BASE_URL}${targetPath}`);
	targetUrl.search = new URL(c.req.url).search;
	if (process.env.NODE_ENV === "development") {
		targetUrl.searchParams.delete("token");
	}
	const headers = buildProxyHeaders(c.req.raw.headers, targetUrl, apiKey);
	if (targetPath !== path) {
		headers.set("content-type", "application/json");
		headers.delete("content-length");
	}
	const requestInit: RequestInit & { duplex?: "half" } = {
		method: c.req.method,
		headers,
		body: requestBody,
	};
	if (requestBody instanceof ReadableStream) {
		requestInit.duplex = "half";
	}

	logger.info("Dev AI proxy request", {
		projectId: project.id,
		deploymentId: payload.deploymentId,
		method: c.req.method,
		path,
	});

	const response = await fetch(targetUrl, requestInit);

	if (response.status === 401 || response.status === 403) {
		const errorText = await response.text();
		logger.error("LLM Gateway auth request failed", {
			projectId: project.id,
			deploymentId: payload.deploymentId,
			status: response.status,
			error: errorText,
		});

		throw new HTTPException(500, {
			message: "AI upstream request failed",
		});
	}

	await createAILog(project, payload, c.req.url, c.req.method, path, response);

	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
});
