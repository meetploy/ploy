/**
 * Trace ID header name (simple custom header for user-provided trace IDs)
 */
export const TRACE_ID_HEADER = "X-Trace-Id";

/**
 * W3C Trace Context header name
 * Format: {version}-{trace-id}-{parent-id}-{trace-flags}
 * Example: 00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01
 */
export const TRACEPARENT_HEADER = "traceparent";

/**
 * Google Cloud Trace Context header name
 * Format: TRACE_ID/SPAN_ID;o=TRACE_TRUE
 * Example: 105445aa7843bc8bf206b12000100000/1;o=1
 */
export const CLOUD_TRACE_CONTEXT_HEADER = "X-Cloud-Trace-Context";

/**
 * Extracts the trace ID from a traceparent header value.
 * Traceparent format: {version}-{trace-id}-{parent-id}-{trace-flags}
 *
 * @param traceparent - The traceparent header value
 * @returns The trace ID or null if invalid format
 */
export function extractTraceIdFromTraceparent(
	traceparent: string,
): string | null {
	const parts = traceparent.split("-");
	// traceparent has 4 parts: version, trace-id, parent-id, trace-flags
	if (parts.length >= 2 && parts[1] && parts[1].length === 32) {
		return parts[1];
	}
	return null;
}

/**
 * Extracts the trace ID from an X-Cloud-Trace-Context header value.
 * Format: TRACE_ID/SPAN_ID;o=TRACE_TRUE
 *
 * @param cloudTraceContext - The X-Cloud-Trace-Context header value
 * @returns The trace ID or null if invalid format
 */
export function extractTraceIdFromCloudTraceContext(
	cloudTraceContext: string,
): string | null {
	const slashIndex = cloudTraceContext.indexOf("/");
	const traceId =
		slashIndex !== -1
			? cloudTraceContext.substring(0, slashIndex)
			: cloudTraceContext;
	if (traceId && traceId.length > 0) {
		return traceId;
	}
	return null;
}

/**
 * Extracts the trace ID from request headers.
 * Checks X-Trace-Id first, then X-Cloud-Trace-Context, then traceparent header.
 *
 * @param headers - Object with header values, or a function to get headers
 * @returns The trace ID or null if not found
 */
export function extractTraceId(
	headers:
		| Record<string, string | undefined>
		| ((name: string) => string | null),
): string | null {
	const getHeader =
		typeof headers === "function"
			? headers
			: (name: string) => headers[name] ?? headers[name.toLowerCase()] ?? null;

	// Check X-Trace-Id first (simple custom header)
	const traceIdHeader = getHeader(TRACE_ID_HEADER);
	if (traceIdHeader) {
		return traceIdHeader;
	}

	// Check X-Cloud-Trace-Context (GCP load balancer)
	const cloudTraceContext = getHeader(CLOUD_TRACE_CONTEXT_HEADER);
	if (cloudTraceContext) {
		return extractTraceIdFromCloudTraceContext(cloudTraceContext);
	}

	// Check traceparent header (W3C Trace Context)
	const traceparent = getHeader(TRACEPARENT_HEADER);
	if (traceparent) {
		return extractTraceIdFromTraceparent(traceparent);
	}

	return null;
}
