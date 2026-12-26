import { isRequestId } from "./request-diagnostics.js";
import { requestFailureCause } from "./request-failure.js";

import type { RequestAttribution } from "./request-diagnostics.js";

export const REQUEST_ID_HEADER = "X-Request-Id";

export const ATTRIBUTION_HEADERS = {
	response_source: "X-Ploy-Response-Source",
	failure_domain: "X-Ploy-Failure-Domain",
	error_code: "X-Ploy-Error-Code",
	attribution: "X-Ploy-Attribution",
} as const;

const ATTRIBUTION_VALUES = {
	response_source: ["platform", "application", "unknown"],
	failure_domain: [
		"none",
		"platform_dependency",
		"platform_internal",
		"application_input",
		"unknown",
	],
	error_code: [
		"none",
		"dependency_unavailable",
		"dependency_timeout",
		"dependency_connection_failed",
		"input_rejected",
		"application_response",
		"worker_invocation_failed",
		"cpu_limit_exceeded",
		"platform_request_failed",
		"unknown",
	],
	attribution: ["confirmed", "unknown"],
} as const;

export type ResponseAttribution = {
	-readonly [Key in keyof typeof ATTRIBUTION_VALUES]: (typeof ATTRIBUTION_VALUES)[Key][number];
};

/** What a failed request is counted as when nothing else is kept about it. */
export const COUNTED_FAILURES = [
	"platform_dependency",
	"platform_runtime",
	"application_input",
	"application_exception",
	"application_response",
	"unknown",
] as const satisfies readonly RequestAttribution["category"][];

export type CountedFailure = (typeof COUNTED_FAILURES)[number];

/** The category of a request that was answered with a status of 500 or more. */
export function countedFailure(
	attribution: ResponseAttribution,
): CountedFailure {
	if (
		attribution.failure_domain === "platform_dependency" ||
		attribution.failure_domain === "application_input"
	) {
		return attribution.failure_domain;
	}
	switch (attribution.error_code) {
		case "worker_invocation_failed":
			return "application_exception";
		case "application_response":
			return "application_response";
		default:
			return attribution.response_source === "platform"
				? "platform_runtime"
				: "unknown";
	}
}

/**
 * The category of a request that broke off after its status was sent, from how
 * the runtime ended the app and the handler. A client that left is none.
 */
export function countedFailureOfOutcome(
	appOutcome: string | null | undefined,
	handlerOutcome: string | null | undefined,
): CountedFailure | undefined {
	const cause = (outcome: string | null | undefined) =>
		requestFailureCause({ statusCode: null, outcome: outcome ?? null });
	switch (cause(appOutcome)) {
		case "cpuLimit":
		case "memoryLimit":
			return "application_input";
		case "exception":
			return "application_exception";
		case "platform":
			return "platform_runtime";
		case "timeout":
			return undefined;
		default: {
			const ofHandler = cause(handlerOutcome);
			return ofHandler && ofHandler !== "timeout" ? "unknown" : undefined;
		}
	}
}

// Only use on responses from another trusted dispatcher, never customer code.
export function trustedResponseAttribution(
	response: Response,
): ResponseAttribution {
	const result: ResponseAttribution = {
		response_source: "unknown",
		failure_domain: "unknown",
		error_code: "unknown",
		attribution: "unknown",
	};
	for (const key of Object.keys(ATTRIBUTION_HEADERS) as Array<
		keyof ResponseAttribution
	>) {
		const value = response.headers.get(ATTRIBUTION_HEADERS[key]);
		if (
			value &&
			(ATTRIBUTION_VALUES[key] as readonly string[]).includes(value)
		) {
			Object.assign(result, { [key]: value });
		}
	}
	return result;
}

export function requestId(value: string | null | undefined): string {
	return isRequestId(value) ? value : crypto.randomUUID();
}

export function withRequestId(request: Request): Request {
	const headers = new Headers(request.headers);
	headers.set(REQUEST_ID_HEADER, requestId(headers.get(REQUEST_ID_HEADER)));
	return new Request(request, { headers });
}

export function withRequestAttribution(
	response: Response,
	id: string,
	attribution: ResponseAttribution,
): Response {
	const result = new Response(response.body, response);
	result.headers.set(REQUEST_ID_HEADER, id);
	for (const key of Object.keys(ATTRIBUTION_HEADERS) as Array<
		keyof typeof ATTRIBUTION_HEADERS
	>) {
		result.headers.set(ATTRIBUTION_HEADERS[key], attribution[key]);
	}
	return result;
}

export function dependencyFailureAttribution(
	errorCode: string | undefined,
	inputRejected = false,
): ResponseAttribution {
	if (inputRejected) {
		return {
			response_source: "platform",
			failure_domain: "application_input",
			error_code: "input_rejected",
			attribution: "confirmed",
		};
	}
	const timeout = [
		"UND_ERR_HEADERS_TIMEOUT",
		"UND_ERR_BODY_TIMEOUT",
		"UND_ERR_CONNECT_TIMEOUT",
		"ETIMEDOUT",
	].includes(errorCode ?? "");
	const connection = [
		"ECONNRESET",
		"ECONNREFUSED",
		"EPIPE",
		"ENOTFOUND",
		"EAI_AGAIN",
		"UND_ERR_SOCKET",
	].includes(errorCode ?? "");
	return {
		response_source: "platform",
		failure_domain: timeout || connection ? "platform_dependency" : "unknown",
		error_code: timeout
			? "dependency_timeout"
			: connection
				? "dependency_connection_failed"
				: "unknown",
		attribution: timeout || connection ? "confirmed" : "unknown",
	};
}
