import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { resolveDeployment } from "@/services/deployment-resolver.js";
import { hashVisitor, inferContentType } from "@/utils/visitor-hash.js";

import { insertRequestLog } from "@meetploy/clickhouse";
import { db, deductOrganizationCredits } from "@meetploy/db";
import { logger } from "@meetploy/logger";

export const requestsRoutes = new OpenAPIHono();
const REQUEST_LOG_BASE_PRICE = new Decimal("0.0001");
const REQUEST_LOG_CPU_RATE = new Decimal("0.00001");

function calculateRequestLogCost(cpuTimeMs: number): Decimal {
	return REQUEST_LOG_BASE_PRICE.plus(REQUEST_LOG_CPU_RATE.mul(cpuTimeMs));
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
	};

	try {
		// Resolve deployment from URL
		const host = new URL(payload.url).host;
		const typedResolveDeployment = resolveDeployment as (
			url: string,
		) => Promise<{ deploymentId: string }>;
		const { deploymentId } = await typedResolveDeployment(host);
		const deployment = await db.query.deployment.findFirst({
			where: { id: deploymentId },
			with: {
				project: {
					columns: {
						id: true,
						organizationId: true,
					},
				},
			},
		});

		if (!deployment?.project) {
			throw new HTTPException(404, {
				message: "Deployment project not found",
			});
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
		const price = calculateRequestLogCost(payload.cpuTime ?? 0);

		await insertRequestLog({
			id: payload.id,
			createdAt: payload.createdAt,
			deploymentId,
			projectId: deployment.project.id,
			organizationId: deployment.project.organizationId,
			method: payload.method,
			path,
			url: payload.url,
			headers: payload.headers ?? {},
			statusCode: payload.statusCode ?? null,
			clientIp: payload.clientIp ?? null,
			wallTime: payload.wallTime ?? null,
			cpuTime: payload.cpuTime ?? null,
			outcome: payload.outcome ?? null,
			timestamp: payload.eventTimestamp
				? new Date(payload.eventTimestamp).toISOString()
				: payload.createdAt,
			responseContentType: responseContentType ?? null,
			origin: payload.origin ?? null,
			requestSize: null,
			responseSize: null,
			visitorHash: visitorHash ?? null,
			traceId: payload.traceId ?? null,
			price: new Decimal(price).toNumber(),
		});
		await deductOrganizationCredits(
			deployment.project.organizationId,
			price.toString(),
		);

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
