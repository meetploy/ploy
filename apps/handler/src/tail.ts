import { id } from "@steebchen/id";

import { formatError } from "@/error.js";
import { isUserWorkerScriptName, userWorkerDeploymentId } from "@/worker-id.js";

import {
	countedFailureOfOutcome,
	extractTraceId,
	fullHour,
	shouldLogRequest,
	isRequestId,
	MAX_LOG_FIELD_CHARS,
	REQUEST_ID_HEADER,
	REQUEST_LOGS_HEADER,
	truncateLogString,
	workerInvocationKind,
} from "@meetploy/shared";

import { sendDiagnostic, type DiagnosticEnv } from "./diagnostics.js";
import { errorType } from "./report.js";
import { anonymousLog, type RequestLogsState } from "./request-logs.js";
import {
	AI_TOKEN_ENTRYPOINT,
	ANONYMOUS_OUTBOUND_ENTRYPOINT,
	SERVICE_CALL_MARKER,
	SERVICE_CALLER_HEADER,
	SERVICE_ENTRYPOINT,
	type ServiceCallMarker,
} from "./scoped-service.js";
import {
	invocationTenant,
	parseTenantCpuShareLimit,
	TENANT_HEADER,
	TenantCpuTracker,
	THROTTLED_TENANTS_PATH,
} from "./tenant-cpu.js";
import { findTailMarker, REQUEST_FAILURE_MARKER } from "./trace-markers.js";
import {
	USER_WORKER_ATTEMPT_MARKER,
	USER_WORKER_USAGE_WAIT_MS,
	WorkerUsageCorrelator,
} from "./worker-usage.js";

import type { TraceEvent } from "@meetploy/shared";

interface Env extends DiagnosticEnv {
	internal: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
	// Name of the handler pod (its HOSTNAME), recorded on each request log.
	HANDLER_POD?: string | null;
	// Share of the thread one project may use while it is busy; unset turns
	// throttling off.
	TENANT_CPU_SHARE_LIMIT?: string;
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

interface TailLog {
	level: string;
	message: unknown[];
	timestamp: number;
	/** Set on the log of an uncaught exception. */
	exception?: { name: string; message: string; hasStack: boolean };
	/** Set on a log Ploy writes about the request, not one the app wrote. */
	platform?: "cpuLimit";
}

/** An exception's name is a class name; anything longer is not useful. */
const MAX_EXCEPTION_NAME_CHARS = 200;
/** The metadata copy identifies the error; the log message has the full text. */
const MAX_EXCEPTION_METADATA_CHARS = 1024;

/**
 * An uncaught exception as an error-level log with its stack, marked so error
 * issues can tell it from a console.error call. A thrown value that is not an
 * Error has no stack.
 */
export function exceptionLog(
	exception: NonNullable<TraceEvent["exceptions"]>[number],
): TailLog {
	const name = truncateLogString(exception.name, MAX_EXCEPTION_NAME_CHARS);
	const message = truncateLogString(exception.message, MAX_LOG_FIELD_CHARS);
	return {
		level: "error",
		message: exception.stack
			? [name, message, truncateLogString(exception.stack, MAX_LOG_FIELD_CHARS)]
			: [name, message],
		timestamp: exception.timestamp,
		exception: {
			name,
			message: truncateLogString(
				exception.message,
				MAX_EXCEPTION_METADATA_CHARS,
			),
			hasStack: Boolean(exception.stack),
		},
	};
}

const WORKER_LOG_TAG = "[__worker__]";
const HIDDEN_LOG_TAG = "[__hidden__]";

const workerUsage = new WorkerUsageCorrelator();
const tenantCpu = new TenantCpuTracker();

// Timeout for internal log and request ingestion calls (ms)
const INTERNAL_INGEST_TIMEOUT_MS = 5_000;
// Per-line prefix written by buildWorkerConsoleCode's __ployPrefixLines into
// process.stdout/stderr chunks. Strip it from any captured string fragments
// so the dashboard never shows the raw tag.
const WORKER_LINE_PREFIX_REGEX = /^\[__worker__\] /gm;

/** Turns a line that is kept out of the output into what "full" would store. */
function unhideLine(value: unknown): unknown {
	return typeof value === "string"
		? value.replaceAll(HIDDEN_LOG_TAG, WORKER_LOG_TAG)
		: value;
}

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

interface ServiceCall {
	call: ServiceCallMarker;
}

/**
 * The attribution the handler pinned for a service-binding call, or null when
 * the event carries no well-formed marker.
 */
function findServiceCall(event: TraceEvent): ServiceCall | null {
	const call = findTailMarker(event, SERVICE_CALL_MARKER)?.[
		SERVICE_CALL_MARKER
	];
	if (typeof call !== "object" || call === null) {
		return null;
	}
	const { requestId, deploymentId, host, callerDeploymentId } = call as Record<
		string,
		unknown
	>;
	if (
		typeof requestId !== "string" ||
		typeof deploymentId !== "string" ||
		typeof host !== "string" ||
		typeof callerDeploymentId !== "string"
	) {
		return null;
	}
	return {
		call: { requestId, deploymentId, host, callerDeploymentId },
	};
}

/**
 * Headers of a service-binding call as the handler served it. The calling
 * worker wrote the originals, so every platform header it set is dropped and
 * the request ID and host the handler pinned take their place.
 */
export function serviceCallHeaders(
	headers: Record<string, string>,
	call: ServiceCallMarker,
): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) {
		const lower = name.toLowerCase();
		if (
			lower.startsWith("x-ploy-") ||
			lower === REQUEST_ID_HEADER.toLowerCase()
		) {
			continue;
		}
		result[name] = value;
	}
	result[REQUEST_ID_HEADER] = call.requestId;
	result["X-Ploy-Host"] = call.host;
	return result;
}

/** The deployment an event belongs to and how its requests are recorded. */
interface EventScope {
	requestLogs: RequestLogsState;
	deploymentId?: string;
	projectId?: string;
	organizationId?: string;
}

async function postInternal(
	env: Env,
	path: string,
	body: object,
	headers: Record<string, string> = {},
): Promise<Response> {
	const response = await env.internal.fetch(`http://internal${path}`, {
		method: "POST",
		signal: AbortSignal.timeout(INTERNAL_INGEST_TIMEOUT_MS),
		headers: {
			"Content-Type": "application/json",
			...headers,
		},
		body: JSON.stringify(body),
	});
	if (!response.ok) {
		throw new Error(`Internal ingestion returned ${response.status}`);
	}
	return response;
}

/**
 * The scope of an event whose own setting is unknown: the handler answered
 * before it resolved the deployment, or could not read the setting. Asks with
 * the host alone, so nothing about the caller leaves the handler until "full"
 * is confirmed. Null if the host serves no deployment.
 */
async function confirmScope(
	env: Env,
	requestUrl: string,
	scope: EventScope,
): Promise<EventScope | null> {
	const response = await postInternal(env, "/requests/setting", {
		host: new URL(requestUrl).host,
		deploymentId: scope.deploymentId,
		projectId: scope.projectId,
	});
	const { scope: confirmed } = (await response.json()) as {
		scope: EventScope | null;
	};
	return confirmed && { ...scope, ...confirmed };
}

function recordUserWorkerUsage(event: TraceEvent): void {
	// A service-binding call carries whatever headers the calling worker set,
	// including its own attempt ID, so it must not report usage for it.
	if (event.entrypoint === SERVICE_ENTRYPOINT) {
		return;
	}
	const attemptId = getHeader(
		event.event?.request?.headers ?? {},
		"X-Ploy-Attempt-Id",
	);
	if (!attemptId) {
		return;
	}
	const tenant = invocationTenant(event);
	if (tenant) {
		tenantCpu.record(tenant, event.cpuTime ?? 0);
	}
	workerUsage.record(attemptId, {
		cpuTime: event.cpuTime ?? 0,
		wallTime: event.wallTime ?? 0,
		outcome: event.outcome,
	});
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
export function cpuLimitExceededLog(event: TraceEvent): TailLog {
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
		platform: "cpuLimit",
	};
}

export default {
	// The dispatcher polls the projects refused for using more than their
	// share of the thread.
	fetch(request: Request, env: Env): Response {
		if (new URL(request.url).pathname !== THROTTLED_TENANTS_PATH) {
			return new Response("Not found", { status: 404 });
		}
		const limit = parseTenantCpuShareLimit(env.TENANT_CPU_SHARE_LIMIT);
		return Response.json({
			tenants: limit === undefined ? [] : tenantCpu.throttled(limit),
		});
	},

	async tail(events: TraceEvent[], env: Env) {
		await processEvents(events, env, false);
	},
};

/**
 * Receives the events of customer code, apart from those of the handler: a
 * worker can log anything, also a marker of the handler.
 */
export const UserWorkerTail = {
	async tail(events: TraceEvent[], env: Env) {
		await processEvents(events, env, true);
	},
};

async function processEvents(
	events: TraceEvent[],
	env: Env,
	fromUserWorker: boolean,
): Promise<void> {
	// Record user worker usage first, so a dispatcher event never waits on a
	// user worker event that is queued behind it in the same batch.
	for (const event of events) {
		recordUserWorkerUsage(event);
	}
	for (const event of events) {
		// Extract request URL if available
		const rawRequestUrl = event.event?.request?.url;
		// A worker refreshing its AI token is platform bookkeeping, not a request.
		// Nor is what a worker sends to the internet.
		if (
			!rawRequestUrl ||
			event.entrypoint === AI_TOKEN_ENTRYPOINT ||
			event.entrypoint === ANONYMOUS_OUTBOUND_ENTRYPOINT
		) {
			continue;
		}

		const isDispatcherCandidate =
			!fromUserWorker &&
			(event.scriptName === "main" ||
				event.scriptName === null ||
				event.scriptName === undefined);
		// A service-binding call is served by the dispatcher, but the request it
		// reports is the one the calling worker built.
		const serviceCall =
			isDispatcherCandidate && event.entrypoint === SERVICE_ENTRYPOINT
				? findServiceCall(event)
				: undefined;
		// Only the service entrypoint logs this marker. Anywhere else it was
		// forged, or the runtime stopped reporting the entrypoint; either way
		// the event's headers cannot be trusted to attribute it.
		if (
			serviceCall === null ||
			(serviceCall === undefined &&
				isDispatcherCandidate &&
				findTailMarker(event, SERVICE_CALL_MARKER) !== undefined)
		) {
			continue;
		}

		// Extract trace ID from request headers or generate a new one
		// This allows request correlation across logs and request entries
		const rawRequestHeaders = event.event?.request?.headers ?? {};
		const requestHeaders = serviceCall
			? serviceCallHeaders(rawRequestHeaders, serviceCall.call)
			: rawRequestHeaders;
		const workflowExecutionId = getHeader(
			requestHeaders,
			"X-Ploy-Workflow-Execute",
		);
		const scopeMarker = isDispatcherCandidate
			? findTailMarker(event, "__ployRequestScope")
			: undefined;
		const attemptMarker = isDispatcherCandidate
			? findTailMarker(event, USER_WORKER_ATTEMPT_MARKER)
			: undefined;
		const attemptHeader = getHeader(requestHeaders, "X-Ploy-Attempt-Id");
		const announcedAttemptId = attemptMarker?.[USER_WORKER_ATTEMPT_MARKER];
		// The dispatcher's attempt ID is generated per request, so it never
		// equals an X-Ploy-Attempt-Id the client sent. A user worker's request
		// carries the header, and only a user worker can log a marker that
		// matches its own header.
		const invokedAttemptId =
			typeof announcedAttemptId === "string" &&
			announcedAttemptId !== attemptHeader
				? announcedAttemptId
				: undefined;
		// Both the main dispatcher worker and dynamically loaded user workers
		// are tailed, so a request served by a user worker produces two trace
		// events. Only the dispatcher event ingests the request log — it exists
		// for every request, including static projects that never reach a user
		// worker — and takes the user worker's CPU time from its event. User
		// worker events still contribute their console logs. workerd reports
		// no script name for either, so a user worker event is recognized by
		// the attempt ID the dispatcher passes to it.
		const isUserWorkerEvent =
			fromUserWorker ||
			isUserWorkerScriptName(event.scriptName) ||
			(attemptHeader !== undefined &&
				scopeMarker === undefined &&
				invokedAttemptId === undefined);
		if (
			isUserWorkerEvent &&
			event.exceptions?.length &&
			getHeader(requestHeaders, REQUEST_LOGS_HEADER) === undefined
		) {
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
		const requestUrl = resolveLogRequestUrl(rawRequestUrl, requestHeaders);
		if (!requestUrl) {
			// Skip internal requests unless they are workflow execution requests
			continue;
		}
		// Judge the resolved URL, not the raw one: cron, queue, timer and
		// workflow invocations are dialed on the handler pod's IP, so their raw
		// URL looks internal while X-Ploy-Host names the deployment they ran
		// for. Each workflow invocation runs one step and is logged like any
		// other job, so its CPU time is metered.
		const shouldIngestRequestLog =
			!isUserWorkerEvent && shouldLogRequest(requestUrl);
		const traceId = extractTraceId(requestHeaders) ?? id();
		const workflow: WorkflowLogContext | null = workflowExecutionId
			? {
					workflowId: getHeader(requestHeaders, "X-Ploy-Workflow-Id"),
					workflowExecutionId,
					workflowName: getHeader(requestHeaders, "X-Ploy-Workflow-Name"),
				}
			: null;

		const requestId = getHeader(requestHeaders, "X-Request-Id") ?? "";
		const announcedScope = (
			scopeMarker as
				| { __ployRequestScope: EventScope & { requestId?: string } }
				| undefined
		)?.__ployRequestScope;
		const markedScope =
			announcedScope?.requestId === requestId ? announcedScope : undefined;
		// Add exceptions as error-level logs with full stack traces
		const logs: TailLog[] = [
			...(event.logs ?? []),
			...(event.exceptions?.map(exceptionLog) ?? []),
			...(isUserWorkerEvent && event.outcome === "exceededCpu"
				? [cpuLimitExceededLog(event)]
				: []),
		];

		const isRequest =
			event.event?.request !== undefined && shouldIngestRequestLog;
		// Most requests log nothing, and the ingest would only resolve the host
		// to throw the result away.
		if (logs.length === 0 && !isRequest) {
			continue;
		}

		let scope: EventScope = isUserWorkerEvent
			? {
					// The dispatcher sets the header unless the setting is "full".
					requestLogs:
						(getHeader(requestHeaders, REQUEST_LOGS_HEADER) as
							| RequestLogsState
							| undefined) ?? "full",
					deploymentId: userWorkerDeploymentId(event.scriptName),
					projectId: getHeader(requestHeaders, TENANT_HEADER),
				}
			: {
					requestLogs: markedScope?.requestLogs ?? "unknown",
					deploymentId:
						serviceCall?.call.deploymentId ?? markedScope?.deploymentId,
					projectId: markedScope?.projectId,
					organizationId: markedScope?.organizationId,
				};
		if (scope.requestLogs !== "full" && scope.requestLogs !== "off") {
			try {
				const confirmed = await confirmScope(env, requestUrl, scope);
				if (!confirmed) {
					continue;
				}
				scope = confirmed;
			} catch (error) {
				// The internal API counts and stores, so the event is lost with it.
				// eslint-disable-next-line no-console
				console.error("[tail] Failed to read the request logs setting", {
					error: errorType(error),
				});
				continue;
			}
		}
		const keepsRequestLogs = scope.requestLogs === "full";
		// Ploy's own lines name the request only where it is stored as well.
		const requestReference = keepsRequestLogs
			? { request_id: getHeader(requestHeaders, "X-Request-Id") }
			: {};

		if (logs.length > 0) {
			try {
				// Generate IDs and timestamps at the source (before HTTP latency)
				// to ensure accurate timing regardless of network delays
				const now = new Date().toISOString();
				const isHidden =
					isUserWorkerEvent &&
					getHeader(requestHeaders, REQUEST_LOGS_HEADER) !== undefined;
				const logsWithIds = logs.map(({ exception, platform, ...log }) => {
					const extractedMetadata = extractInternalLogMetadata(
						isHidden ? log.message.map(unhideLine) : log.message,
					);
					const metadata: Record<string, unknown> = {
						source: isUserWorkerEvent ? "worker" : "dispatcher",
					};
					if (extractedMetadata.workflowStep) {
						metadata.workflowStep = extractedMetadata.workflowStep;
					}
					if (exception) {
						metadata.exception = exception;
					}
					if (platform) {
						metadata.platform = platform;
					}
					return {
						...log,
						id: id(),
						createdAt: now,
						message: extractedMetadata.message,
						metadata,
					};
				});

				const source = {
					deploymentId: scope.deploymentId,
					projectId: scope.projectId,
					workflow,
				};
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

				await (keepsRequestLogs
					? postInternal(
							env,
							"/logs/ingest",
							{
								...source,
								url: requestUrl,
								callerDeploymentId:
									serviceCall?.call.callerDeploymentId ??
									getHeader(requestHeaders, SERVICE_CALLER_HEADER),
								traceId,
								event: eventWithExceptions,
							},
							{ [REQUEST_ID_HEADER]: requestId },
						)
					: postInternal(
							env,
							"/logs/ingest",
							{
								...source,
								url: new URL("/", requestUrl).href,
								event: {
									logs: logsWithIds.map((log) =>
										anonymousLog(
											isUserWorkerEvent
												? log
												: // What failed, without the details: an error can name
													// the requested file.
													{ ...log, message: log.message.slice(0, 1) },
										),
									),
								},
							},
							{ [REQUEST_LOGS_HEADER]: "off" },
						));
			} catch (error) {
				// eslint-disable-next-line no-console
				console.error("[tail] Failed to send logs to internal API", {
					...requestReference,
					error: keepsRequestLogs ? formatError(error) : errorType(error),
				});
			}
		}

		// Send request log to internal API
		if (event.event?.request && isRequest) {
			try {
				const userWorkerUsage = invokedAttemptId
					? await workerUsage.take(invokedAttemptId, USER_WORKER_USAGE_WAIT_MS)
					: undefined;
				if (invokedAttemptId && !userWorkerUsage) {
					// eslint-disable-next-line no-console
					console.warn("[tail] User worker usage missing", {
						...requestReference,
					});
				}

				// A service call's platform headers were dropped above, so only
				// the platform's job dispatchers can mark a request as a job.
				const invocation = workerInvocationKind((name) =>
					getHeader(requestHeaders, name),
				);

				// The same for both settings, so that they cost the same.
				const measured = {
					deploymentId: scope.deploymentId,
					organizationId: scope.organizationId,
					statusCode: event.event.response?.status,
					cpuTime: userWorkerUsage?.cpuTime ?? event.cpuTime,
					requestSize: event.event.request.bodySize,
					responseSize: event.event.response?.bodySize,
				};
				if (!keepsRequestLogs) {
					await postInternal(
						env,
						"/requests/count",
						{
							...measured,
							hour: fullHour(event.eventTimestamp ?? Date.now()).toISOString(),
							kind: invocation,
							failure:
								findTailMarker(event, REQUEST_FAILURE_MARKER)?.[
									REQUEST_FAILURE_MARKER
								] ??
								countedFailureOfOutcome(
									userWorkerUsage?.outcome,
									event.outcome,
								),
						},
						{ [REQUEST_LOGS_HEADER]: "off" },
					);
					continue;
				}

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

				await postInternal(
					env,
					"/requests/ingest",
					{
						...measured,
						id: requestLogId,
						createdAt: requestLogCreatedAt,
						url: requestUrl,
						traceId,
						requestId: isRequestId(requestId) ? requestId : undefined,
						projectId: scope.projectId,
						callerDeploymentId: serviceCall?.call.callerDeploymentId,
						trigger: invocation === "request" ? undefined : invocation,
						method: event.event.request.method,
						headers: serviceCall ? requestHeaders : event.event.request.headers,
						// workerd only knows the edge's address; public ingress puts
						// the client's in X-Real-IP.
						clientIp:
							event.event.request.cf?.clientIp ??
							getHeader(requestHeaders, "X-Real-IP"),
						wallTime: event.wallTime,
						responseContentType: event.event.response?.contentType,
						outcome:
							userWorkerUsage?.outcome && userWorkerUsage.outcome !== "ok"
								? userWorkerUsage.outcome
								: event.outcome,
						eventTimestamp: event.eventTimestamp,
						origin,
						userAgent,
						handlerPod: env.HANDLER_POD || undefined,
					},
					{ [REQUEST_ID_HEADER]: requestId },
				);
			} catch (error) {
				// eslint-disable-next-line no-console
				console.error("[tail] Failed to send request log to internal API", {
					...requestReference,
					error: keepsRequestLogs ? formatError(error) : errorType(error),
				});
			}
		}
	}
}
