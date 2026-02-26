/**
 * HTTP request log data for unified log format
 */
export interface HttpLogData {
	method: string;
	path: string;
	statusCode: number | null;
	wallTime: number | null;
	cpuTime?: number | null;
	headers?: Record<string, string>;
	clientIp?: string;
	url?: string;
	outcome?: string;
	responseContentType?: string;
	origin?: string;
	requestSize?: number;
	responseSize?: number;
}

/**
 * Unified log message format for all log types.
 * - `message`: For string-based logs (e.g., console.log("hello"))
 * - `payload`: For non-string or additional data (e.g., console.log({ key: 'value' }))
 * - `http`: For HTTP request logs
 * - `traceId`: Optional trace ID for request correlation (from X-Trace-Id header or auto-generated)
 *
 * Only one of these fields is required.
 */
export interface UnifiedLogMessage {
	message?: string;
	payload?: unknown;
	http?: HttpLogData;
	traceId?: string;
}

/**
 * Converts console.log arguments to the unified log format.
 *
 * Rules:
 * - Single string argument: { message: "string" }
 * - Single non-string argument: { payload: value }
 * - Multiple arguments with first being string: { message: "string", payload: [rest...] }
 * - Multiple arguments with first not being string: { payload: [all...] }
 *
 * @param args - Array of console.log arguments
 * @returns UnifiedLogMessage in the standardized format
 */
export function formatToUnifiedLog(args: unknown[]): UnifiedLogMessage {
	if (args.length === 0) {
		return {};
	}

	const firstArg = args[0];

	if (args.length === 1) {
		if (typeof firstArg === "string") {
			return { message: firstArg };
		}
		return { payload: firstArg };
	}

	// Multiple arguments
	if (typeof firstArg === "string") {
		return {
			message: firstArg,
			payload: args.length === 2 ? args[1] : args.slice(1),
		};
	}

	return { payload: args };
}

/**
 * Normalize a log message to ensure it is a UnifiedLogMessage object.
 * Handles cases where the message is stored as a raw array (e.g. ["some log text"])
 * from console.log capture, converting it to the proper object format.
 *
 * @param message - The raw message value from the database (may be array, string, or object)
 * @returns A properly structured UnifiedLogMessage
 */
export function normalizeLogMessage(message: unknown): UnifiedLogMessage {
	if (Array.isArray(message)) {
		return formatToUnifiedLog(message);
	}
	if (typeof message === "string") {
		return { message };
	}
	if (message && typeof message === "object") {
		return message as UnifiedLogMessage;
	}
	return {};
}

const MAX_PAYLOAD_PREVIEW_LENGTH = 80;

/**
 * Extracts a displayable string message from a UnifiedLogMessage.
 * Also handles raw array messages that haven't been normalized yet.
 *
 * Priority:
 * - .message if available
 * - .payload?.message if payload is an object with message property
 * - Stringified .payload (truncated)
 *
 * @param logMessage - The unified log message object (or raw array/string from DB)
 * @returns A string suitable for display
 */
export function formatUnifiedLogMessage(logMessage: unknown): string {
	if (!logMessage) {
		return "";
	}

	// Normalize any raw value (array, string, etc.) to UnifiedLogMessage
	const normalized = normalizeLogMessage(logMessage);

	// Primary: use .message if available
	if (normalized.message !== undefined) {
		return normalized.message;
	}

	// Fallback: check for .payload?.message
	if (
		normalized.payload !== undefined &&
		normalized.payload !== null &&
		typeof normalized.payload === "object"
	) {
		const payload = normalized.payload as Record<string, unknown>;
		if (typeof payload.message === "string") {
			return payload.message;
		}
	}

	// Final fallback: stringify payload with truncation
	if (normalized.payload !== undefined && normalized.payload !== null) {
		const stringified = JSON.stringify(normalized.payload);
		if (stringified.length > MAX_PAYLOAD_PREVIEW_LENGTH) {
			return stringified.substring(0, MAX_PAYLOAD_PREVIEW_LENGTH) + "...";
		}
		return stringified;
	}

	return "";
}
