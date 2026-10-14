import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { resolveDeploymentId } from "@/services/deployment-resolver.js";
import { hashVisitor, inferContentType } from "@/utils/visitor-hash.js";

import { publishRequestLogEntry } from "@meetploy/cache";
import { logger } from "@meetploy/logger";

import type { QueuedRequestLogEntry } from "@meetploy/cache";

export const requestsRoutes = new OpenAPIHono();

const ingestRoute = createRoute({
	method: "post",
	path: "/ingest",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						id: z.string(),
						createdAt: z.string(),
						url: z.string(),
						traceId: z.string().optional(),
						requestId: z.string().uuid().optional(),
						deploymentId: z
							.string()
							.regex(/^[A-Za-z0-9_-]{1,64}$/)
							.optional(),
						method: z.string(),
						headers: z.record(z.string(), z.string()).optional(),
						statusCode: z.number().optional(),
						clientIp: z.string().optional(),
						wallTime: z.number().optional(),
						cpuTime: z.number().optional(),
						outcome: z.string().optional(),
						eventTimestamp: z.number().optional(),
						origin: z.string().optional(),
						userAgent: z.string().optional(),
						handlerPod: z.string().max(253).optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						success: z.boolean(),
					}),
				},
			},
			description: "Request log ingestion successful",
		},
	},
});

requestsRoutes.openapi(ingestRoute, async (c) => {
	const payload = c.req.valid("json") as {
		id: string;
		createdAt: string;
		url: string;
		traceId?: string;
		requestId?: string;
		deploymentId?: string;

		method: string;
		headers?: Record<string, string>;
		statusCode?: number;
		clientIp?: string;
		wallTime?: number;
		cpuTime?: number;
		outcome?: string;
		eventTimestamp?: number;
		origin?: string;
		userAgent?: string;
		handlerPod?: string;
	};

	try {
		// Resolve deployment from URL
		const host = new URL(payload.url).host;
		const deploymentId =
			payload.deploymentId ?? (await resolveDeploymentId(host));

		// A redirecting host serves no deployment, so there is nothing to
		// attribute the request to. Publishing it would poison the batch insert
		// because request_log.deployment_id is NOT NULL.
		if (!deploymentId) {
			return c.json({ success: true });
		}

		// Extract path from URL
		const parsedUrl = new URL(payload.url);
		const path = parsedUrl.pathname + parsedUrl.search;

		// Compute visitor hash for analytics
		const typedHashVisitor = hashVisitor as (
			ip: string,
			userAgent: string,
		) => string;
		const visitorHash: string | undefined =
			payload.clientIp && payload.userAgent
				? typedHashVisitor(payload.clientIp, payload.userAgent)
				: undefined;

		// Infer content type from path
		const typedInferContentType = inferContentType as (path: string) => string;
		const responseContentType: string = typedInferContentType(path);

		// Publish request log to Redis stream for async processing
		// Use pre-generated id and createdAt from handler to ensure accurate timing
		const entry: QueuedRequestLogEntry = {
			id: payload.id,
			createdAt: payload.createdAt,
			deploymentId,
			method: payload.method,
			path,
			url: payload.url,
			headers: payload.headers ?? {},
			statusCode: payload.statusCode,
			clientIp: payload.clientIp,
			wallTime: payload.wallTime,
			cpuTime: payload.cpuTime,
			outcome: payload.outcome,
			timestamp: payload.eventTimestamp
				? new Date(payload.eventTimestamp).toISOString()
				: payload.createdAt,
			// Analytics fields
			responseContentType,
			origin: payload.origin,
			visitorHash,
			traceId: payload.traceId,
			requestId: payload.requestId,
			handlerPod: payload.handlerPod,
		};
		await publishRequestLogEntry(entry);

		return c.json({ success: true });
	} catch (error) {
		if (error instanceof HTTPException) {
			// log error except if 404 as it happens for unrelated or old deployment urls
			if (error.status !== 404) {
				logger.error("HTTPException during request log ingestion", {
					url: payload.url,
					status: error.status,
					message: error.message,
				});
			}
			throw error;
		}

		logger.error("Failed to ingest request log", {
			url: payload.url,
			err: error,
		});

		throw new HTTPException(500, {
			message: "Failed to ingest request log",
		});
	}
});
