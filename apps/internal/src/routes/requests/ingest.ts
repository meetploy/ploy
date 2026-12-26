import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { resolveDeploymentId } from "@/services/deployment-resolver.js";
import { hashVisitor, inferContentType } from "@/utils/visitor-hash.js";

import { publishRequestLogEntry } from "@meetploy/cache";
import { db } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	redactAddress,
	redactOrigin,
	WORKER_JOB_KINDS,
	type WorkerJobKind,
} from "@meetploy/shared";
import { recordAnalyticsRequestLink } from "@meetploy/tools/analytics-identity";

import type { QueuedRequestLogEntry } from "@meetploy/cache";

export const requestsRoutes = new OpenAPIHono();

/** Not an x-ploy-* name: public ingress strips those reserved headers. */
const ANALYTICS_CONTEXT_HEADER = "ploy-analytics-context";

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

	// The handler redacts both already, except one from before it did.
	const url = redactAddress(payload.url);
	const origin = payload.origin && redactOrigin(payload.origin);

	try {
		// Resolve deployment from URL
		const host = new URL(url).host;
		const deploymentId =
			payload.deploymentId ?? (await resolveDeploymentId(host));

		// A redirecting host serves no deployment, so there is nothing to
		// attribute the request to. Publishing it would poison the batch insert
		// because request_log.deployment_id is NOT NULL.
		if (!deploymentId) {
			return c.json({ success: true });
		}

		// Extract path from URL
		const parsedUrl = new URL(url);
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

		// workerd builds before ploy.8 do not report the response's Content-Type
		const typedInferContentType = inferContentType as (path: string) => string;
		const responseContentType: string =
			mediaType(payload.responseContentType) ?? typedInferContentType(path);

		// Publish request log to Redis stream for async processing
		// Use pre-generated id and createdAt from handler to ensure accurate timing
		const entry: QueuedRequestLogEntry = {
			id: payload.id,
			createdAt: payload.createdAt,
			deploymentId,
			method: payload.method,
			path,
			url,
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
			timestamp: payload.eventTimestamp
				? new Date(payload.eventTimestamp).toISOString()
				: payload.createdAt,
			// Analytics fields
			responseContentType,
			origin,
			visitorHash,
			traceId: payload.traceId,
			requestId: payload.requestId,
			handlerPod: payload.handlerPod,
			callerDeploymentId: payload.callerDeploymentId,
			trigger: payload.trigger,
		};
		await publishRequestLogEntry(entry);
		await linkAnalyticsRequest(payload.id, deploymentId, payload.headers);

		return c.json({ success: true });
	} catch (error) {
		if (error instanceof HTTPException) {
			// log error except if 404 as it happens for unrelated or old deployment urls
			if (error.status !== 404) {
				logger.error("HTTPException during request log ingestion", {
					url,
					status: error.status,
					message: error.message,
				});
			}
			throw error;
		}

		logger.error("Failed to ingest request log", {
			url,
			err: error,
		});

		throw new HTTPException(500, {
			message: "Failed to ingest request log",
		});
	}
});
/**
 * Link a request to a consented product analytics context sent by the SDK's
 * same-origin fetch. The header value is never stored; failure never drops
 * the request log.
 */
async function linkAnalyticsRequest(
	id: string,
	deploymentId: string,
	headers: Record<string, string> | undefined,
): Promise<void> {
	const context = Object.entries(headers ?? {}).find(
		([name]) => name.toLowerCase() === ANALYTICS_CONTEXT_HEADER,
	)?.[1];
	if (!context || !z.uuid().safeParse(context).success) {
		return;
	}
	try {
		const deployment = await db.query.deployment.findFirst({
			where: { id: deploymentId },
			columns: { projectId: true },
		});
		if (deployment?.projectId) {
			await recordAnalyticsRequestLink(deployment.projectId, id, context);
		}
	} catch (error) {
		logger.warn("Failed to link request to analytics context", {
			deploymentId,
			err: error,
		});
	}
}
