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
 * Validates that a trace ID looks like a real value and not an unresolved
 * template placeholder (e.g. "{http.request.trace_id}" from a misconfigured
 * reverse proxy like Caddy).
 */
function isValidTraceId(traceId: string): boolean {
	if (!traceId || traceId.includes("{") || traceId.includes("}")) {
		return false;
	}
	return true;
}

/**
 * Extracts the trace ID from request headers.
 * Checks X-Trace-Id first, then traceparent header.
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
	if (traceIdHeader && isValidTraceId(traceIdHeader)) {
		return traceIdHeader;
	}

	// Check traceparent header (W3C Trace Context)
	const traceparent = getHeader(TRACEPARENT_HEADER);
	if (traceparent && isValidTraceId(traceparent)) {
		return extractTraceIdFromTraceparent(traceparent);
	}

	return null;
}
