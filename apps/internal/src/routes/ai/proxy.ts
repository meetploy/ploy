import { OpenAPIHono } from "@hono/zod-openapi";
import { id } from "@steebchen/id";
import { HTTPException } from "hono/http-exception";

import { publishLiveLogEntry } from "@meetploy/cache";
import { db, LiveLogKind, LiveLogLevel } from "@meetploy/db";
import { setDiagnosticOrganization } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import { diagnoseAIToken, isPaidPlan, verifyAIToken } from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

export const aiRoutes = new OpenAPIHono<ServerTypes>();

const LLM_GATEWAY_BASE_URL =
	process.env.LLM_GATEWAY_BASE_URL ?? "https://api.llmgateway.io";
const AI_RUN_PATH = "/run";

/**
 * Headers that must not be forwarded upstream.
 *
 * `authorization` / `x-api-key` carry the caller's Ploy AI token, which is
 * replaced with the llmgateway key below and must never leak upstream. The rest
 * are hop-by-hop or describe the inbound connection, not the request we send.
 *
 * Everything else is forwarded deliberately: the AI SDK gateway protocol
 * carries its parameters in headers (`ai-language-model-id`,
 * `ai-gateway-protocol-version`, `ai-language-model-streaming`, …) rather than
 * in the body, so dropping unknown headers breaks it. An allowlist would go
 * stale every time the protocol grows a header.
 */
const STRIPPED_REQUEST_HEADERS = new Set([
	"authorization",
	"x-api-key",
	"host",
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	// The body is re-serialized below, so an inbound length may not match.
	"content-length",
	"cookie",
	// Let the HTTP client negotiate its own encoding, as it did before headers
	// were forwarded. Passing the caller's through can make llmgateway pick an
	// encoding the client decodes transparently while leaving `content-encoding`
	// on the response we stream back, which the worker would then decode twice.
	"accept-encoding",
]);

export function buildUpstreamHeaders(
	incoming: Headers,
	apiKey: string,
): Headers {
	const headers = new Headers();

	for (const [name, value] of incoming.entries()) {
		const lower = name.toLowerCase();
		if (STRIPPED_REQUEST_HEADERS.has(lower)) {
			continue;
		}
		// Workers add inbound-connection metadata that means nothing upstream.
		if (
			lower.startsWith("cf-") ||
			lower.startsWith("x-forwarded-") ||
			lower.startsWith("x-ploy-")
		) {
			continue;
		}
		headers.set(name, value);
	}

	headers.set("Authorization", `Bearer ${apiKey}`);
	if (!headers.has("Content-Type")) {
		headers.set("Content-Type", "application/json");
	}

	return headers;
}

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
	const rawApiKey = process.env.LLM_GATEWAY_API_KEY;
	if (!rawApiKey) {
		throw new HTTPException(503, {
			message: "AI service not configured",
		});
	}

	// A trailing newline/space in the configured secret (a common copy-paste or
	// `echo | gh secret set` mistake) would otherwise be sent verbatim as
	// `Bearer <key>\n`, which llmgateway rejects with a 401 that looks identical
	// to a valid-key failure. Trim defensively and flag it so it's diagnosable.
	const apiKey = rawApiKey.trim();
	if (apiKey !== rawApiKey) {
		logger.warn("LLM_GATEWAY_API_KEY had surrounding whitespace; trimmed", {
			rawLength: rawApiKey.length,
			trimmedLength: apiKey.length,
		});
	}

	const url = new URL(c.req.url);
	const token =
		url.searchParams.get("token") ??
		c.req.header("Authorization")?.replace("Bearer ", "") ??
		// Anthropic-style SDKs send the key in x-api-key.
		c.req.header("x-api-key");

	let projectId: string | undefined;
	let deploymentId: string | undefined;

	if (token) {
		try {
			const payload = await verifyAIToken(token);
			if (!payload) {
				// verifyAIToken collapses malformed / expired / signature-mismatch
				// into null. Re-inspect (without the signature) so the log says
				// WHICH it is — a structurally valid, unexpired token that still
				// fails means the signing secret differs from this verifier's.
				const diag = diagnoseAIToken(token);
				const reason =
					diag.format === "malformed"
						? "malformed-token"
						: diag.expired
							? "token-expired"
							: "signature-mismatch (PLOY_AI_TOKEN_SECRET differs from the signer or is unset on one side)";

				logger.warn("Ploy AI token verification failed", {
					reason,
					tokenLength: token.length,
					tokenFormat: diag.format,
					tokenExpired: diag.expired,
					projectId: diag.projectId,
					ployAiTokenSecretConfigured: diag.secretConfigured,
					nodeEnv: process.env.NODE_ENV ?? null,
				});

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
			if (organizationId) {
				setDiagnosticOrganization(c, organizationId);
			}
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
	if (!isPaidPlan(organizationPlan)) {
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

	const headers = buildUpstreamHeaders(c.req.raw.headers, apiKey);
	if (path === AI_RUN_PATH) {
		// AI.run() bodies are re-serialized as JSON above, so the caller's own
		// content type no longer describes what we send.
		headers.set("Content-Type", "application/json");
	}

	// Log a non-sensitive fingerprint of the key so a wrong/rotated/mangled
	// LLM_GATEWAY_API_KEY can be told apart from a valid one without ever
	// printing the secret. `prefix` matches what's visible in the gateway UI.
	const apiKeyFingerprint = {
		apiKeyLength: apiKey.length,
		apiKeyPrefix: apiKey.slice(0, 6),
	};

	logger.info("Forwarding AI request to llmgateway", {
		organizationId,
		projectId,
		deploymentId,
		method: c.req.method,
		path,
		targetPath,
		targetUrl,
		...apiKeyFingerprint,
	});

	try {
		const response = await fetch(targetUrl, {
			method: c.req.method,
			headers,
			body: requestBody,
		});

		if (!response.ok) {
			// Surface llmgateway's own error body so an upstream auth/quota
			// rejection is distinguishable from Ploy's token failure above —
			// both otherwise read as "Invalid or expired token".
			const upstreamBody = await response.clone().text();
			logger.error("llmgateway returned a non-OK response", {
				organizationId,
				projectId,
				deploymentId,
				status: response.status,
				targetUrl,
				body: upstreamBody.slice(0, 1000),
				...apiKeyFingerprint,
			});
		} else {
			logger.info("AI proxy response", {
				organizationId,
				projectId,
				status: response.status,
				path,
			});
		}

		// Reading a clone of a streaming body drains the upstream response before
		// anything is returned, which turns every streamed completion (SSE chat
		// completions, the AI SDK gateway's language-model stream) into a single
		// buffered chunk delivered once the model is done. Usage/cost only ever
		// arrives on a JSON body anyway, so skip the log for streams and pass the
		// body straight through.
		const isJsonResponse = (
			response.headers.get("content-type") ?? ""
		).includes("application/json");

		// Create live log entry with AI cost if deployment ID is available
		if (deploymentId && response.ok && isJsonResponse) {
			try {
				const responseData = (await response.clone().json()) as Record<
					string,
					unknown
				>;
				const usage = responseData.usage as Record<string, unknown> | undefined;
				const aiCost = usage?.cost_usd_total as number | undefined;

				// Extract response metadata without the choices field for privacy
				const { choices: _choices, ...responseMetadata } = responseData;

				// Queued like every other live log rather than inserted inline, so
				// an AI response never waits on (or holds) a pooled connection.
				const createdAt = new Date().toISOString();
				await publishLiveLogEntry({
					id: id(),
					createdAt,
					timestamp: createdAt,
					deploymentId,
					requestUrl: c.req.url,
					level: LiveLogLevel.INFO,
					kind: LiveLogKind.AI,
					message: {
						payload: {
							type: "ai-request",
							method: c.req.method,
							path,
							status: response.status,
						},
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
