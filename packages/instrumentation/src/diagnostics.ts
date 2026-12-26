import { randomUUID } from "node:crypto";

import { createMiddleware } from "hono/factory";

import {
	decideRequestLogs,
	logger,
	requestLogMode,
	withRequestLogContext,
} from "@meetploy/logger";
import {
	diagnosticCodes,
	isRequestId,
	parseDiagnosticEvent,
	REQUEST_ID_HEADER,
	REQUEST_LOGS_HEADER,
} from "@meetploy/shared";

import type { RequestLogMode } from "@meetploy/logger";
import type { DiagnosticService, DiagnosticEvent } from "@meetploy/shared";
import type { Context } from "hono";

const diagnosticCauses = new WeakMap<
	Error,
	{ service: DiagnosticService; code: DiagnosticEvent["code"] }
>();
export function withDiagnosticCause(
	error: Error,
	service: DiagnosticService,
	code?: string | null,
): Error {
	diagnosticCauses.set(error, {
		service,
		code: diagnosticCodes.find((value) => value === code) ?? "internal",
	});
	return error;
}
/** The failure code of the platform service that caused an error, if known. */
export function diagnosticCauseCode(
	error: unknown,
): DiagnosticEvent["code"] | undefined {
	return error instanceof Error ? diagnosticCauses.get(error)?.code : undefined;
}
const responseDependencies = new WeakMap<
	Context,
	{ service: DiagnosticService; code: DiagnosticEvent["code"] }
>();
export function setDiagnosticDependency(
	context: Context,
	service: DiagnosticService,
	code?: string | null,
): void {
	responseDependencies.set(context, {
		service,
		code: diagnosticCodes.find((value) => value === code) ?? "internal",
	});
}
const diagnosticScopes = new WeakMap<Context, string>();
export function setDiagnosticOrganization(
	context: Context,
	organizationId: string,
): void {
	diagnosticScopes.set(context, organizationId);
}

export interface DiagnosticMiddlewareOptions {
	/**
	 * Path prefixes of the routes that look up the project of a request. Their
	 * lines wait until the route says whether the request may be named.
	 */
	undecidedPaths?: readonly string[];
	/**
	 * Others can call the service from outside, so the header does not count:
	 * a caller could hide from its lines and traces with it.
	 */
	isPublic?: boolean;
}

/** How a service may log a request, going by its path and its header. */
export function initialRequestLogs(
	path: string,
	header: string | string[] | undefined,
	{ undecidedPaths = [], isPublic = false }: DiagnosticMiddlewareOptions = {},
): RequestLogMode {
	if (header !== undefined && !isPublic) {
		return "off";
	}
	return undecidedPaths.some((prefix) => path.startsWith(prefix))
		? "undecided"
		: "full";
}

/** Below 500 the lookup worked and found no project to protect. */
function decideByStatus(status: number): void {
	if (requestLogMode() === "undecided") {
		decideRequestLogs(status < 500 ? "full" : "off");
	}
}

/**
 * For a service that others can call: the lines of its `undecidedPaths` wait
 * until the route knows the project. All other requests are left alone.
 */
export function createUndecidedRequestMiddleware(
	options: DiagnosticMiddlewareOptions & { isPublic: true },
) {
	return createMiddleware(async (c, next) => {
		const requestLogs = initialRequestLogs(c.req.path, undefined, options);
		if (requestLogs === "full") {
			await next();
			return;
		}
		await withRequestLogContext({ requestLogs }, async () => {
			await next();
			decideByStatus(c.res.status);
		});
	});
}

export function createDiagnosticMiddleware(
	service: DiagnosticService,
	options: DiagnosticMiddlewareOptions = {},
) {
	return createMiddleware(async (c, next) => {
		const started = performance.now();
		const candidateId = c.req.header(REQUEST_ID_HEADER);
		const requestLogs = await withRequestLogContext(
			{
				requestId: isRequestId(candidateId) ? candidateId : undefined,
				attemptId: c.req.header("X-Ploy-Attempt-Id"),
				requestLogs: initialRequestLogs(
					c.req.path,
					c.req.header(REQUEST_LOGS_HEADER),
					options,
				),
			},
			async () => {
				await next();
				decideByStatus(c.res.status);
				return requestLogMode();
			},
		);
		if (requestLogs !== "full") {
			return;
		}
		if (process.env.PLOY_DIAGNOSTICS_ENABLED !== "true") {
			return;
		}
		const requestId = c.req.header(REQUEST_ID_HEADER);
		if (!isRequestId(requestId) || c.res.status < 400) {
			return;
		}
		try {
			const cause =
				(c.error ? diagnosticCauses.get(c.error) : undefined) ??
				responseDependencies.get(c);
			const code = cause?.code ?? c.res.headers.get("X-Ploy-Error-Code");
			if (
				c.res.status < 500 &&
				code !== "invalid_input" &&
				code !== "resource_limit"
			) {
				return;
			}
			const event = parseDiagnosticEvent({
				version: 1,
				eventId: randomUUID(),
				requestId,
				attemptId: c.req.header("X-Ploy-Attempt-Id"),
				organizationId:
					diagnosticScopes.get(c) ?? c.req.param("organizationId"),
				traceId: c.get("traceId"),
				spanId: c.get("spanId"),
				kind: "dependency_failure",
				dependency: cause?.service,
				service:
					service === "internal" && c.req.path.startsWith("/ai/")
						? "ai"
						: service === "internal" && c.req.path.includes("/auth/")
							? "auth"
							: service,
				phase: c.req.path.endsWith("/ingest") ? "ingest" : "managed_request",
				code: diagnosticCodes.find((value) => value === code) ?? "internal",
				timestamp: new Date().toISOString(),
				durationMs: performance.now() - started,
				status: c.res.status,
				responseSource: "platform",
				streamState: "unknown",
			});
			if (event) {
				logger.info("Request diagnostic", { diagnostic: event });
				c.header("X-Ploy-Cause-Event-Id", event.eventId);
				if (cause) {
					c.header("X-Ploy-Dependency", cause.service);
					c.header("X-Ploy-Error-Code", cause.code);
				}
			}
		} catch {
			logger.warn("Service diagnostic delivery failed");
		}
	});
}
