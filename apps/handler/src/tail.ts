import { id } from "@steebchen/id";

import { formatError } from "@/error.js";
import { isUserWorkerScriptName, userWorkerDeploymentId } from "@/worker-id.js";

import {
	extractTraceId,
	shouldLogRequest,
	isRequestId,
} from "@meetploy/shared";

import { sendDiagnostic, type DiagnosticEnv } from "./diagnostics.js";

import type { TraceEvent } from "@meetploy/shared";

interface Env extends DiagnosticEnv {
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

const WORKER_LOG_TAG = "[__worker__]";

// Timeout for internal log and request ingestion calls (ms)
const INTERNAL_INGEST_TIMEOUT_MS = 5_000;
// Per-line prefix written by buildWorkerConsoleCode's __ployPrefixLines into
// process.stdout/stderr chunks. Strip it from any captured string fragments
// so the dashboard never shows the raw tag.
const WORKER_LINE_PREFIX_REGEX = /^\[__worker__\] /gm;

function stripWorkerLinePrefix(value: unknown): unknown {
	if (typeof value !== "string") {
		return value;
	}
	return value.replace(WORKER_LINE_PREFIX_REGEX, "");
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
	let result = message;

	if (result.length > 0 && result[0] === WORKER_LOG_TAG) {
		result = result.slice(1);
	}

	let workflowStep: WorkflowStepLogContext | null = null;
	if (result.length > 0) {
		const lastEntry = result.at(-1);
		if (
			typeof lastEntry === "object" &&
			lastEntry !== null &&
			"__ployInternalLogMeta" in (lastEntry as InternalLogMetadataMarker)
		) {
			const internalMetadata = (lastEntry as InternalLogMetadataMarker)
				.__ployInternalLogMeta;
			workflowStep = internalMetadata?.workflowStep ?? null;
			result = result.slice(0, -1);
		}
	}

	return {
		message: result.map(stripWorkerLinePrefix),
		workflowStep,
	};
}

/**
 * The runtime stops a deployment that spends its CPU limit without logging
 * anything, so the deployment's logs say why its request failed.
 */
export function cpuLimitExceededLog(event: TraceEvent): {
	level: string;
	message: string[];
	timestamp: number;
} {
	const used =
		typeof event.cpuTime === "number" && event.cpuTime > 0
			? ` after ${Math.round(event.cpuTime)} ms of CPU time`
			: "";
	return {
		level: "error",
		message: [
			`Worker exceeded its CPU time limit and was stopped${used}. Move heavy work out of the request, or split it into smaller pieces.`,
		],
		timestamp: event.eventTimestamp ?? Date.now(),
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
			// Both the main dispatcher worker and dynamically loaded user workers
			// are tailed, so a request served by a user worker produces two trace
			// events. Only the dispatcher event ingests the request log — it exists
			// for every request, including static projects that never reach a user
			// worker — while user-worker events still contribute their console logs.
			const isUserWorkerEvent = isUserWorkerScriptName(event.scriptName);
			if (isUserWorkerEvent && event.exceptions?.length) {
				await sendDiagnostic(env, {
					version: 1,
					eventId: crypto.randomUUID(),
					requestId: getHeader(requestHeaders, "X-Request-Id") ?? "",
					attemptId: getHeader(requestHeaders, "X-Ploy-Attempt-Id"),
					kind: "application_exception",
					service: "handler",
					phase: "invoke",
					code: "uncaught_exception",
					responseSource: "application",
					streamState: "unknown",
					timestamp: new Date(event.eventTimestamp ?? Date.now()).toISOString(),
				});
			}
			const shouldIngestRequestLog =
				!workflowExecutionId &&
				!isUserWorkerEvent &&
				shouldLogRequest(rawRequestUrl);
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

			const scopeMarker =
				event.scriptName === "main" ||
				event.scriptName === null ||
				event.scriptName === undefined
					? event.logs
							?.flatMap((log) => log.message)
							.find(
								(value) =>
									typeof value === "object" &&
									value !== null &&
									"__ployRequestScope" in value,
							)
					: undefined;
			const scope =
				scopeMarker && typeof scopeMarker === "object"
					? (
							scopeMarker as {
								__ployRequestScope: {
									requestId?: string;
									deploymentId?: string;
								};
							}
						).__ployRequestScope
					: undefined;
			// Add exceptions as error-level logs with full stack traces
			const logs = [
				...(event.logs ?? []).filter(
					(log) =>
						scopeMarker === undefined || !log.message.includes(scopeMarker),
				),
				...(event.exceptions?.map((exception) => ({
					level: "error",
					message: exception.stack
						? [exception.name, exception.message, exception.stack]
						: [exception.name, exception.message],
					timestamp: exception.timestamp,
				})) ?? []),
				...(isUserWorkerEvent && event.outcome === "exceededCpu"
					? [cpuLimitExceededLog(event)]
					: []),
			];

			// Most requests log nothing, and the ingest would only resolve the host
			// to throw the result away.
			if (logs.length > 0) {
				try {
					// Generate IDs and timestamps at the source (before HTTP latency)
					// to ensure accurate timing regardless of network delays
					const now = new Date().toISOString();
					const logsWithIds = logs.map((log) => {
						const extractedMetadata = extractInternalLogMetadata(log.message);
						const metadata: Record<string, unknown> = {
							source: isUserWorkerEvent ? "worker" : "dispatcher",
						};
						if (extractedMetadata.workflowStep) {
							metadata.workflowStep = extractedMetadata.workflowStep;
						}
						return {
							...log,
							id: id(),
							createdAt: now,
							message: extractedMetadata.message,
							metadata,
						};
					});

					const eventWithExceptions = {
						logs: logsWithIds,
						eventTimestamp: event.eventTimestamp,
						event: event.event,
						outcome: event.outcome,
						scriptName: event.scriptName,
						wallTime: event.wallTime,
						cpuTime: event.cpuTime,
						truncated: event.truncated,
						executionModel: event.executionModel,
					};

					const ingestResponse = await env.internal.fetch(
						"http://internal/logs/ingest",
						{
							method: "POST",
							signal: AbortSignal.timeout(INTERNAL_INGEST_TIMEOUT_MS),
							headers: {
								"Content-Type": "application/json",
								"X-Request-Id": getHeader(requestHeaders, "X-Request-Id") ?? "",
							},
							body: JSON.stringify({
								url: requestUrl,
								deploymentId:
									userWorkerDeploymentId(event.scriptName) ??
									(scope?.requestId ===
									getHeader(requestHeaders, "X-Request-Id")
										? scope?.deploymentId
										: undefined),
								traceId,
								workflow,
								event: eventWithExceptions,
							}),
						},
					);
					if (!ingestResponse.ok) {
						throw new Error(
							`Internal ingestion returned ${ingestResponse.status}`,
						);
					}
				} catch (error) {
					const formattedError = formatError(error);
					// eslint-disable-next-line no-console
					console.error("[tail] Failed to send logs to internal API", {
						request_id: getHeader(requestHeaders, "X-Request-Id"),
						error: formattedError,
					});
				}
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

					const ingestResponse = await env.internal.fetch(
						"http://internal/requests/ingest",
						{
							method: "POST",
							signal: AbortSignal.timeout(INTERNAL_INGEST_TIMEOUT_MS),
							headers: {
								"Content-Type": "application/json",
								"X-Request-Id": getHeader(requestHeaders, "X-Request-Id") ?? "",
							},
							body: JSON.stringify({
								id: requestLogId,
								createdAt: requestLogCreatedAt,
								url: requestUrl,
								traceId,
								requestId: isRequestId(
									getHeader(requestHeaders, "X-Request-Id"),
								)
									? getHeader(requestHeaders, "X-Request-Id")
									: undefined,
								deploymentId:
									scope?.requestId ===
									(getHeader(requestHeaders, "X-Request-Id") ?? "")
										? scope?.deploymentId
										: undefined,
								method: event.event.request.method,
								headers: event.event.request.headers,
								statusCode: event.event.response?.status,
								clientIp: event.event.request.cf?.clientIp,
								wallTime: event.wallTime,
								cpuTime: event.cpuTime,
								requestSize: event.event.request.bodySize,
								responseSize: event.event.response?.bodySize,
								responseContentType: event.event.response?.contentType,
								outcome: event.outcome,
								eventTimestamp: event.eventTimestamp,
								origin,
								userAgent,
							}),
						},
					);
					if (!ingestResponse.ok) {
						throw new Error(
							`Internal ingestion returned ${ingestResponse.status}`,
						);
					}
				} catch (error) {
					const formattedError = formatError(error);
					// eslint-disable-next-line no-console
					console.error("[tail] Failed to send request log to internal API", {
						request_id: getHeader(requestHeaders, "X-Request-Id"),
						error: formattedError,
					});
				}
			}
		}
	},
};
