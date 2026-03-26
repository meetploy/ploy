import { id } from "@steebchen/id";

import { formatError } from "@/error.js";

import { extractTraceId, shouldLogRequest } from "@meetploy/shared";

import type { TraceEvent } from "@meetploy/shared";

interface Env {
	internal: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
}

/**
 * Calculate wall time from log timestamps when not provided by the runtime.
 * This is a fallback for local development where workerd doesn't populate wallTime.
 * Returns time in milliseconds.
 */
function calculateWallTimeFromLogs(event: TraceEvent): number | undefined {
	// If wallTime is provided by the runtime, use it
	if (event.wallTime !== undefined && event.wallTime > 0) {
		return event.wallTime;
	}

	// Look for our timing markers first (most accurate)
	let startTimestamp: number | undefined;
	let endTimestamp: number | undefined;

	if (event.logs) {
		for (const log of event.logs) {
			if (log.timestamp && Array.isArray(log.message)) {
				const msg = log.message[0];
				if (msg === "[ploy:timing] request_start") {
					startTimestamp = log.timestamp;
				} else if (msg === "[ploy:timing] request_end") {
					endTimestamp = log.timestamp;
				}
			}
		}
	}

	// If we have both timing markers, calculate duration
	if (startTimestamp !== undefined && endTimestamp !== undefined) {
		return endTimestamp - startTimestamp;
	}

	// Fallback: collect all timestamps from logs and exceptions
	const timestamps: number[] = [];

	if (event.eventTimestamp) {
		timestamps.push(event.eventTimestamp);
	}

	if (event.logs) {
		for (const log of event.logs) {
			if (log.timestamp) {
				timestamps.push(log.timestamp);
			}
		}
	}

	if (event.exceptions) {
		for (const exception of event.exceptions) {
			if (exception.timestamp) {
				timestamps.push(exception.timestamp);
			}
		}
	}

	// If we have at least 2 timestamps, calculate the duration
	if (timestamps.length >= 2) {
		const minTimestamp = Math.min(...timestamps);
		const maxTimestamp = Math.max(...timestamps);
		return maxTimestamp - minTimestamp;
	}

	// If we only have the event timestamp, we can't calculate duration
	return undefined;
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

function extractInternalLogMetadata(message: unknown[]): {
	message: unknown[];
	workflowStep: WorkflowStepLogContext | null;
} {
	if (message.length === 0) {
		return { message, workflowStep: null };
	}

	const lastEntry = message.at(-1);
	if (
		typeof lastEntry !== "object" ||
		lastEntry === null ||
		!("__ployInternalLogMeta" in (lastEntry as InternalLogMetadataMarker))
	) {
		return { message, workflowStep: null };
	}

	const internalMetadata = (lastEntry as InternalLogMetadataMarker)
		.__ployInternalLogMeta;
	return {
		message: message.slice(0, -1),
		workflowStep: internalMetadata?.workflowStep ?? null,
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

			// Calculate wall time from logs if not provided by the runtime
			const calculatedWallTime = calculateWallTimeFromLogs(event);

			// Send logs to internal API
			try {
				// Filter out internal timing markers from user-visible logs
				const filteredLogs = (event.logs ?? []).filter((log) => {
					if (Array.isArray(log.message)) {
						const msg = log.message[0];
						if (
							msg === "[ploy:timing] request_start" ||
							msg === "[ploy:timing] request_end"
						) {
							return false;
						}
					}
					return true;
				});

				// Add exceptions as error-level logs with full stack traces
				const logs = [
					...filteredLogs,
					...(event.exceptions?.map((exception) => ({
						level: "error",
						message: exception.stack
							? [exception.name, exception.message, exception.stack]
							: [exception.name, exception.message],
						timestamp: exception.timestamp,
					})) ?? []),
				];

				// Generate IDs and timestamps at the source (before HTTP latency)
				// to ensure accurate timing regardless of network delays
				const now = new Date().toISOString();
				const logsWithIds = logs.map((log) => {
					const extractedMetadata = extractInternalLogMetadata(log.message);
					return {
						...log,
						id: id(),
						createdAt: now,
						message: extractedMetadata.message,
						metadata: extractedMetadata.workflowStep
							? { workflowStep: extractedMetadata.workflowStep }
							: undefined,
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
						wallTime: calculatedWallTime,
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
							wallTime: calculatedWallTime,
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
