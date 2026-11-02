import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { resolveDeploymentId } from "@/services/deployment-resolver.js";
import {
	trackPageview,
	type PageviewIdentity,
} from "@/services/visitor-identity.js";
import { inferContentType } from "@/utils/content-type.js";

import { publishRequestLogEntry } from "@meetploy/cache";
import { logger } from "@meetploy/logger";
import {
	isPageviewRequest,
	WORKER_JOB_KINDS,
	type WorkerJobKind,
} from "@meetploy/shared";

import type { QueuedRequestLogEntry } from "@meetploy/cache";

export const requestsRoutes = new OpenAPIHono();

// request_log.request_size and response_size are int4 columns; one oversized
// value would fail the whole batch insert.
const MAX_INT32 = 2_147_483_647;

function clampToInt32(value: number | undefined): number | undefined {
	return value === undefined ? undefined : Math.min(value, MAX_INT32);
}

// "text/html; charset=utf-8" -> "text/html", so analytics group by media type.
function mediaType(contentType: string | undefined): string | undefined {
	const type = contentType?.split(";")[0].trim().toLowerCase();
	return type || undefined;
}

// Visitor and session tracking is best effort: a Redis failure must not drop
// the request log, so the pageview is kept without an identity.
async function identifyPageview(
	host: string,
	ip: string,
	userAgent: string,
	timestamp: Date,
): Promise<PageviewIdentity | undefined> {
	try {
		return await trackPageview({ host, ip, userAgent, timestamp });
	} catch (error) {
		logger.error("Failed to identify pageview visitor", { host, err: error });
		return undefined;
	}
}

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
						requestSize: z.number().int().nonnegative().optional(),
						responseSize: z.number().int().nonnegative().optional(),
						responseContentType: z.string().optional(),
						outcome: z.string().optional(),
						eventTimestamp: z.number().optional(),
						origin: z.string().optional(),
						userAgent: z.string().optional(),
						handlerPod: z.string().max(253).optional(),
						callerDeploymentId: z.string().max(64).optional(),
						trigger: z.enum(WORKER_JOB_KINDS).optional(),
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
		requestSize?: number;
		responseSize?: number;
		responseContentType?: string;
		outcome?: string;
		eventTimestamp?: number;
		origin?: string;
		userAgent?: string;
		handlerPod?: string;
		callerDeploymentId?: string;
		trigger?: WorkerJobKind;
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

		// workerd builds before ploy.8 do not report the response's Content-Type
		const typedInferContentType = inferContentType as (path: string) => string;
		const responseContentType: string =
			mediaType(payload.responseContentType) ?? typedInferContentType(path);

		const timestamp = payload.eventTimestamp
			? new Date(payload.eventTimestamp)
			: new Date(payload.createdAt);
		const isPageview = isPageviewRequest({
			method: payload.method,
			statusCode: payload.statusCode,
			responseContentType,
			headers: payload.headers,
			internal: Boolean(payload.callerDeploymentId || payload.trigger),
		});
		const identity =
			isPageview && payload.clientIp && payload.userAgent
				? await identifyPageview(
						host,
						payload.clientIp,
						payload.userAgent,
						timestamp,
					)
				: undefined;

		// Publish request log to Redis stream for async processing
		// Use pre-generated id and createdAt from handler to ensure accurate timing
		const entry: QueuedRequestLogEntry = {
			id: payload.id,
			createdAt: payload.createdAt,
			deploymentId,
			method: payload.method,
			path,
			url: payload.url,
			// Only the user agent is ever read back (bot classification at
			// ingest). Full request headers were two thirds of every stored row
			// and carried client credentials such as API keys.
			headers: payload.userAgent ? { "user-agent": payload.userAgent } : {},
			statusCode: payload.statusCode,
			clientIp: payload.clientIp,
			wallTime: payload.wallTime,
			cpuTime: payload.cpuTime,
			requestSize: clampToInt32(payload.requestSize),
			responseSize: clampToInt32(payload.responseSize),
			outcome: payload.outcome,
			timestamp: timestamp.toISOString(),
			// Analytics fields
			responseContentType,
			origin: payload.origin,
			isPageview,
			visitorHash: identity?.visitorHash,
			newVisitor: identity?.newVisitor,
			sessionPageview: identity?.sessionPageview,
			traceId: payload.traceId,
			requestId: payload.requestId,
			handlerPod: payload.handlerPod,
			callerDeploymentId: payload.callerDeploymentId,
			trigger: payload.trigger,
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
