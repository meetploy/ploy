import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { resolveDeploymentId } from "@/services/deployment-resolver.js";

import { publishLiveLogEntry } from "@meetploy/cache";
import { LiveLogLevel } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	formatToUnifiedLog,
	redactAddress,
	redactUncaughtErrorLog,
} from "@meetploy/shared";

import type { QueuedLiveLogEntry } from "@meetploy/cache";

export const logsRoutes = new OpenAPIHono();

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
						deploymentId: z.string().optional(),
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
	const {
		url: requestUrl,
		traceId,
		workflow,
		event,
		deploymentId: requestDeploymentId,
	} = c.req.valid("json") as {
		url: string;
		traceId?: string;
		deploymentId?: string;
		workflow?: IngestWorkflowContext | null;
		event: IngestEvent;
	};
	// The handler redacts already, except one from before it did.
	const url = redactAddress(requestUrl);

	try {
		// Resolve deployment from URL
		const host = new URL(url).hostname;
		const deploymentId =
			requestDeploymentId ?? (await resolveDeploymentId(host));

		// A redirecting host serves no deployment, so there is nothing to
		// attribute the logs to. Publishing them would poison the batch insert
		// because live_log.deployment_id is NOT NULL.
		if (!deploymentId) {
			return c.json({ success: true });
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

			// Acknowledge only after every entry reaches the stream.
			// Use pre-generated id and createdAt from handler to ensure accurate timing
			for (const log of event.logs.map(redactUncaughtErrorLog)) {
				const combinedMetadata = mergeLogMetadata(metadata, log.metadata);
				const entry: QueuedLiveLogEntry = {
					id: log.id,
					createdAt: log.createdAt,
					deploymentId,
					requestUrl: url,
					level: levelMap[log.level] ?? LiveLogLevel.LOG,
					message: formatToUnifiedLog(log.message),
					metadata: combinedMetadata,
					timestamp: log.timestamp
						? new Date(log.timestamp).toISOString()
						: log.createdAt,
					traceId,
				};
				await publishLiveLogEntry(entry);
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
