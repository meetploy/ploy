import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { resolveDeployment } from "@/services/deployment-resolver.js";

import { insertLiveLog } from "@meetploy/clickhouse";
import { db, deductOrganizationCredits, LiveLogLevel } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { formatToUnifiedLog } from "@meetploy/shared";

export const logsRoutes = new OpenAPIHono();
const LIVE_LOG_BASE_PRICE = new Decimal("0.00005");

const traceEventSchema = z.object({
	logs: z
		.array(
			z.object({
				id: z.string(),
				createdAt: z.string(),
				level: z.string(),
				message: z.array(z.unknown()),
				metadata: z.record(z.string(), z.unknown()).optional(),
				timestamp: z.number(),
			}),
		)
		.optional(),
	exceptions: z
		.array(
			z.object({
				name: z.string(),
				message: z.string(),
				timestamp: z.number(),
			}),
		)
		.optional(),
	eventTimestamp: z.number().optional(),
	event: z
		.object({
			request: z
				.object({
					url: z.string(),
					method: z.string(),
					headers: z.record(z.string(), z.string()).optional(),
					cf: z
						.object({
							clientIp: z.string().optional(),
						})
						.optional(),
				})
				.optional(),
			response: z
				.object({
					status: z.number().optional(),
				})
				.optional(),
		})
		.optional(),
	outcome: z.string().optional(),
	scriptName: z.string().nullable().optional(),
	wallTime: z.number().optional(),
	cpuTime: z.number().optional(),
	truncated: z.boolean().optional(),
	executionModel: z.string().optional(),
	diagnosticsChannelEvents: z.array(z.unknown()).optional(),
});

const ingestRoute = createRoute({
	method: "post",
	path: "/ingest",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						url: z.string(),
						traceId: z.string().optional(),
						workflow: z
							.object({
								workflowId: z.string().optional(),
								workflowExecutionId: z.string().optional(),
								workflowName: z.string().optional(),
							})
							.nullable()
							.optional(),
						event: traceEventSchema,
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
			description: "Log ingestion successful",
		},
	},
});

interface IngestLog {
	id: string;
	createdAt: string;
	level: string;
	message: unknown[];
	metadata?: Record<string, unknown>;
	timestamp: number;
}

interface IngestEvent {
	logs?: IngestLog[];
	event?: {
		request?: {
			headers?: Record<string, string>;
		};
	};
}

interface IngestWorkflowContext {
	workflowId?: string;
	workflowExecutionId?: string;
	workflowName?: string;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function mergeLogMetadata(
	baseMetadata: Record<string, unknown> | null,
	logMetadata?: Record<string, unknown>,
): Record<string, unknown> | null {
	if (!baseMetadata && !logMetadata) {
		return null;
	}

	const combinedMetadata = {
		...(baseMetadata ?? {}),
		...(logMetadata ?? {}),
	};

	if (
		isObjectRecord(baseMetadata?.workflow) &&
		isObjectRecord(logMetadata?.workflow)
	) {
		combinedMetadata.workflow = {
			...baseMetadata.workflow,
			...logMetadata.workflow,
		};
	}

	return Object.keys(combinedMetadata).length > 0 ? combinedMetadata : null;
}

logsRoutes.openapi(ingestRoute, async (c) => {
	const { url, traceId, workflow, event } = c.req.valid("json") as {
		url: string;
		traceId?: string;
		workflow?: IngestWorkflowContext | null;
		event: IngestEvent;
	};

	try {
		// Resolve deployment from URL
		const host = new URL(url).hostname;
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

		// Extract user-agent from request headers
		const userAgent =
			event.event?.request?.headers?.["user-agent"] ??
			event.event?.request?.headers?.["User-Agent"];
		const metadata =
			userAgent || workflow
				? {
						...(userAgent ? { headers: { "user-agent": userAgent } } : {}),
						...(workflow ? { workflow } : {}),
					}
				: null;

		// Publish logs to Redis stream for async processing
		if (event.logs && event.logs.length > 0) {
			const levelMap: Record<string, LiveLogLevel> = {
				log: LiveLogLevel.LOG,
				warn: LiveLogLevel.WARN,
				error: LiveLogLevel.ERROR,
				info: LiveLogLevel.INFO,
				debug: LiveLogLevel.DEBUG,
				trace: LiveLogLevel.TRACE,
			};

			// Publish each log entry to Redis stream (fire-and-forget)
			// Use pre-generated id and createdAt from handler to ensure accurate timing
			for (const log of event.logs) {
				const combinedMetadata = mergeLogMetadata(metadata, log.metadata);
				await insertLiveLog({
					id: log.id,
					createdAt: log.createdAt,
					deploymentId,
					projectId: deployment.project.id,
					organizationId: deployment.project.organizationId,
					requestUrl: url,
					level: levelMap[log.level] ?? LiveLogLevel.LOG,
					kind: null,
					message: formatToUnifiedLog(log.message),
					metadata: combinedMetadata,
					timestamp: log.timestamp
						? new Date(log.timestamp).toISOString()
						: log.createdAt,
					traceId: traceId ?? null,
					price: LIVE_LOG_BASE_PRICE.toNumber(),
				});
				await deductOrganizationCredits(
					deployment.project.organizationId,
					LIVE_LOG_BASE_PRICE.toString(),
				);
			}
		}

		return c.json({ success: true });
	} catch (error) {
		if (error instanceof HTTPException) {
			if (error.message.includes("not found")) {
				logger.warn("Deployment not found during log ingestion", { url });
				throw new HTTPException(404, {
					message: "Deployment not found",
				});
			}
			logger.error("HTTPException during log ingestion", {
				url,
				status: error.status,
				message: error.message,
			});
			throw error;
		}

		logger.error("Failed to ingest logs", {
			url,
			error: error instanceof Error ? error.message : String(error),
			stack: error instanceof Error ? error.stack : undefined,
		});

		throw new HTTPException(500, {
			message: "Failed to ingest logs",
		});
	}
});
