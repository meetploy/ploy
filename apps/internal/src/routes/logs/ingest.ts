import { randomUUID } from "node:crypto";

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { hidesCaller, resolveIngestScope } from "@/services/request-logs.js";

import { publishLiveLogEntry } from "@meetploy/cache";
import { LiveLogLevel } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { formatToUnifiedLog, fullHour } from "@meetploy/shared";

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
						projectId: z.string().optional(),
						callerDeploymentId: z.string().optional(),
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

/** Leaves out which run of a workflow logged the line. */
function withoutWorkflowRun(
	metadata: Record<string, unknown> | null,
): Record<string, unknown> | null {
	return (
		metadata &&
		Object.fromEntries(
			Object.entries(metadata).map(([key, value]) =>
				(key === "workflow" || key === "workflowStep") && isObjectRecord(value)
					? [key, { ...value, workflowExecutionId: undefined }]
					: [key, value],
			),
		)
	);
}

logsRoutes.openapi(ingestRoute, async (c) => {
	const { url, traceId, workflow, event, ...source } = c.req.valid("json") as {
		url: string;
		traceId?: string;
		deploymentId?: string;
		projectId?: string;
		callerDeploymentId?: string;
		workflow?: IngestWorkflowContext | null;
		event: IngestEvent;
	};

	// Named in an error only once the project is known to keep request logs.
	let loggedUrl: string | undefined;
	try {
		const scope = await resolveIngestScope({
			host: new URL(url).hostname,
			deploymentId: source.deploymentId,
			projectId: source.projectId,
		});

		// A redirecting host serves no deployment, so there is nothing to
		// attribute the logs to. Publishing them would poison the batch insert
		// because live_log.deployment_id is NOT NULL.
		if (!scope) {
			return c.json({ success: true });
		}
		const { deploymentId, keepsRequestLogs } = scope;
		if (keepsRequestLogs) {
			loggedUrl = url;
		}
		// Nothing that leads back to the request or its caller may be kept.
		const anonymous =
			!keepsRequestLogs || (await hidesCaller(source.callerDeploymentId));

		// Extract user-agent from request headers
		const userAgent = anonymous
			? undefined
			: (event.event?.request?.headers?.["user-agent"] ??
				event.event?.request?.headers?.["User-Agent"]);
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
			for (const log of event.logs) {
				const combinedMetadata = mergeLogMetadata(metadata, log.metadata);
				const timestamp = log.timestamp
					? new Date(log.timestamp).toISOString()
					: log.createdAt;
				const entry: QueuedLiveLogEntry = {
					// The handler's id contains the time.
					id: keepsRequestLogs ? log.id : randomUUID(),
					createdAt: keepsRequestLogs
						? log.createdAt
						: fullHour(new Date(log.createdAt)).toISOString(),
					deploymentId,
					requestUrl: keepsRequestLogs ? url : "",
					level: levelMap[log.level] ?? LiveLogLevel.LOG,
					message: formatToUnifiedLog(log.message),
					metadata: keepsRequestLogs
						? combinedMetadata
						: withoutWorkflowRun(combinedMetadata),
					timestamp: keepsRequestLogs
						? timestamp
						: fullHour(new Date(timestamp)).toISOString(),
					traceId: anonymous ? undefined : traceId,
					anonymous: keepsRequestLogs ? undefined : true,
				};
				await publishLiveLogEntry(entry);
			}
		}

		return c.json({ success: true });
	} catch (error) {
		if (error instanceof HTTPException) {
			if (error.message.includes("not found")) {
				logger.warn("Deployment not found during log ingestion", {
					url: loggedUrl,
				});
				throw new HTTPException(404, {
					message: "Deployment not found",
				});
			}
			logger.error("HTTPException during log ingestion", {
				url: loggedUrl,
				status: error.status,
				message: error.message,
			});
			throw error;
		}

		logger.error("Failed to ingest logs", {
			url: loggedUrl,
			error: error instanceof Error ? error.message : String(error),
			stack: error instanceof Error ? error.stack : undefined,
		});

		throw new HTTPException(500, {
			message: "Failed to ingest logs",
		});
	}
});
