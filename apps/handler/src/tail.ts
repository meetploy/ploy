import { id } from "@steebchen/id";

import { formatError } from "@/error.js";

import { extractTraceId, shouldLogRequest } from "@meetploy/shared";

import type { TraceEvent } from "@meetploy/shared";

interface Env {
	internal: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
}

interface WorkflowLogContext {
	workflowId?: string;
	workflowExecutionId?: string;
	workflowName?: string;
}

interface WorkflowStepLogContext {
	workflowExecutionId?: string;
	stepName?: string;
	stepIndex?: number;
	attempt?: number;
	maxRetries?: number;
}

interface InternalLogMetadataMarker {
	__ployInternalLogMeta?: {
		workflowStep?: WorkflowStepLogContext;
	};
}

interface ExtractedLogMetadata {
	source?: "worker";
	workflowStep?: WorkflowStepLogContext;
}

interface TailLogEntry {
	level: string;
	message: unknown[];
	metadata?: Record<string, unknown>;
	timestamp: number;
}

const WORKER_LOG_PREFIX = "[__worker__]";

function getHeader(
	headers: Record<string, string>,
	name: string,
): string | undefined {
	return (
		headers[name] ?? headers[name.toLowerCase()] ?? headers[name.toUpperCase()]
	);
}

function resolveLogRequestUrl(
	requestUrl: string,
	requestHeaders: Record<string, string>,
): string | null {
	const deploymentHost = getHeader(requestHeaders, "X-Ploy-Host");
	if (deploymentHost) {
		try {
			const parsedRequestUrl = new URL(requestUrl);
			return `https://${deploymentHost}${parsedRequestUrl.pathname}`;
		} catch {
			return `https://${deploymentHost}/_ploy/workflow/execute`;
		}
	}

	if (shouldLogRequest(requestUrl)) {
		return requestUrl;
	}

	return null;
}

function stripWorkerPrefix(value: unknown): {
	isWorkerLog: boolean;
	value: unknown;
} {
	if (typeof value !== "string") {
		return { isWorkerLog: false, value };
	}

	if (value === WORKER_LOG_PREFIX) {
		return {
			isWorkerLog: true,
			value: "",
		};
	}

	const strippedValue = value.replace(/^\[__worker__\]\s?/gm, "");
	return {
		isWorkerLog: strippedValue !== value,
		value: strippedValue,
	};
}

function extractLogMetadata(message: unknown[]): {
	message: unknown[];
	metadata: ExtractedLogMetadata | null;
} {
	if (message.length === 0) {
		return { message, metadata: null };
	}

	let trimmedMessage = message;
	let workflowStep: WorkflowStepLogContext | undefined;

	const lastEntry = message.at(-1);
	if (
		typeof lastEntry !== "object" ||
		lastEntry === null ||
		!("__ployInternalLogMeta" in (lastEntry as InternalLogMetadataMarker))
	) {
		trimmedMessage = message;
	} else {
		const internalMetadata = (lastEntry as InternalLogMetadataMarker)
			.__ployInternalLogMeta;
		workflowStep = internalMetadata?.workflowStep ?? undefined;
		trimmedMessage = message.slice(0, -1);
	}

	let isWorkerLog = false;
	let normalizedMessage = trimmedMessage;

	const firstEntry = trimmedMessage[0];
	if (firstEntry === WORKER_LOG_PREFIX) {
		isWorkerLog = true;
		normalizedMessage = trimmedMessage.slice(1);
	} else if (firstEntry !== undefined) {
		const strippedFirstEntry = stripWorkerPrefix(firstEntry);
		if (strippedFirstEntry.isWorkerLog) {
			isWorkerLog = true;
			normalizedMessage = [
				strippedFirstEntry.value,
				...trimmedMessage.slice(1),
			].filter((entry) => entry !== "");
		}
	}

	const metadata: ExtractedLogMetadata = {
		...(isWorkerLog ? { source: "worker" as const } : {}),
		...(workflowStep ? { workflowStep } : {}),
	};

	return {
		message: normalizedMessage,
		metadata: Object.keys(metadata).length > 0 ? metadata : null,
	};
}

export default {
	async tail(events: TraceEvent[], env: Env) {
		for (const event of events) {
			// Extract request URL if available
			const rawRequestUrl = event.event?.request?.url;
			if (!rawRequestUrl) {
				continue;
			}

			// Extract trace ID from request headers or generate a new one
			// This allows request correlation across logs and request entries
			const requestHeaders = event.event?.request?.headers ?? {};
			const workflowExecutionId = getHeader(
				requestHeaders,
				"X-Ploy-Workflow-Execute",
			);
			const shouldIngestRequestLog =
				!workflowExecutionId && shouldLogRequest(rawRequestUrl);
			const requestUrl = resolveLogRequestUrl(rawRequestUrl, requestHeaders);
			if (!requestUrl) {
				// Skip internal requests unless they are workflow execution requests
				continue;
			}
			const traceId = extractTraceId(requestHeaders) ?? id();
			const workflow: WorkflowLogContext | null = workflowExecutionId
				? {
						workflowId: getHeader(requestHeaders, "X-Ploy-Workflow-Id"),
						workflowExecutionId,
						workflowName: getHeader(requestHeaders, "X-Ploy-Workflow-Name"),
					}
				: null;

			// Send logs to internal API
			try {
				// Add exceptions as error-level logs with full stack traces
				const logs: TailLogEntry[] = [
					...(event.logs ?? []).map((log) => ({ ...log })),
					...(event.exceptions?.map((exception) => ({
						level: "error",
						message: exception.stack
							? [exception.name, exception.message, exception.stack]
							: [exception.name, exception.message],
						metadata: {
							source: "worker" as const,
						},
						timestamp: exception.timestamp,
					})) ?? []),
				];

				// Generate IDs and timestamps at the source (before HTTP latency)
				// to ensure accurate timing regardless of network delays
				const now = new Date().toISOString();
				const logsWithIds = logs.map((log) => {
					const extractedMetadata = extractLogMetadata(log.message);
					const metadata = {
						...(typeof log.metadata === "object" && log.metadata !== null
							? log.metadata
							: {}),
						...(extractedMetadata.metadata ?? {}),
					};

					return {
						...log,
						id: id(),
						createdAt: now,
						message: extractedMetadata.message,
						metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
					};
				});

				// Create a plain object copy to avoid serialization issues
				// Parse and stringify to ensure all nested objects are serializable
				const eventWithExceptions = JSON.parse(
					JSON.stringify({
						logs: logsWithIds,
						eventTimestamp: event.eventTimestamp,
						event: event.event,
						outcome: event.outcome,
						scriptName: event.scriptName,
						wallTime: event.wallTime,
						cpuTime: event.cpuTime,
						truncated: event.truncated,
						executionModel: event.executionModel,
					}),
				) as TraceEvent;

				await env.internal.fetch("http://internal/logs/ingest", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						url: requestUrl,
						traceId,
						workflow,
						event: eventWithExceptions,
					}),
				});
			} catch (error) {
				const formattedError = formatError(error);
				// eslint-disable-next-line no-console
				console.error(
					"[tail] Failed to send logs to internal API",
					formattedError,
				);
			}

			// Send request log to internal API
			if (event.event?.request && shouldIngestRequestLog) {
				try {
					const origin =
						requestHeaders["origin"] ||
						requestHeaders["Origin"] ||
						requestHeaders["referer"] ||
						requestHeaders["Referer"];
					const userAgent =
						requestHeaders["user-agent"] || requestHeaders["User-Agent"];

					// Generate ID and timestamp at the source (before HTTP latency)
					const requestLogId = id();
					const requestLogCreatedAt = new Date().toISOString();

					await env.internal.fetch("http://internal/requests/ingest", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
						},
						body: JSON.stringify({
							id: requestLogId,
							createdAt: requestLogCreatedAt,
							url: requestUrl,
							traceId,
							method: event.event.request.method,
							headers: event.event.request.headers,
							statusCode: event.event.response?.status,
							clientIp: event.event.request.cf?.clientIp,
							wallTime: event.wallTime,
							cpuTime: event.cpuTime,
							outcome: event.outcome,
							eventTimestamp: event.eventTimestamp,
							origin,
							userAgent,
						}),
					});
				} catch (error) {
					const formattedError = formatError(error);
					// eslint-disable-next-line no-console
					console.error(
						"[tail] Failed to send request log to internal API",
						formattedError,
					);
				}
			}
		}
	},
};
