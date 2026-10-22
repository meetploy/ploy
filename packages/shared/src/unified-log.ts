import type { WorkerJobKind } from "./plan.js";
import type {
	DiagnosticEvent,
	RequestAttribution,
} from "./request-diagnostics.js";
/**
 * HTTP request log data for unified log format
 */
export interface HttpLogData {
	requestId?: string | null;
	attribution?: RequestAttribution | null;
	diagnosticTimeline?: Pick<
		DiagnosticEvent,
		"eventId" | "timestamp" | "service" | "code"
	>[];
	method: string | null;
	path: string | null;
	statusCode: number | null;
	wallTime: number | null;
	cpuTime?: number | null;
	headers?: Record<string, string>;
	clientIp?: string | null;
	url?: string | null;
	outcome?: string | null;
	responseContentType?: string | null;
	origin?: string | null;
	requestSize?: number | null;
	responseSize?: number | null;
	/** Deployment that invoked the request through a service binding. */
	caller?: {
		deploymentId: string;
		projectId: string | null;
		projectName: string | null;
	} | null;
	/** Background job that invoked the request. */
	trigger?: WorkerJobKind | null;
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
 * - No arguments: {}
 * - Single string argument: { message: "string" }
 * - Single non-string argument: { payload: value }
 * - Multiple arguments: flattened into a single space-separated `message`
 *   string. Strings are kept verbatim, Errors render as their stack (or
 *   name+message), and other values are JSON-stringified with a fallback to
 *   `String(arg)` when serialization yields nothing useful. Note: this does
 *   not implement console-style placeholder substitution (e.g. `%s`, `%d`).
 *
 * The result is always a {} object, never a raw array or primitive.
 *
 * @param args - Array of console.log arguments
 * @returns UnifiedLogMessage in the standardized format
 */
export function formatToUnifiedLog(args: unknown[]): UnifiedLogMessage {
	if (args.length === 0) {
		return {};
	}

	if (args.length === 1) {
		const firstArg = args[0];
		if (typeof firstArg === "string") {
			return { message: firstArg };
		}
		return { payload: firstArg };
	}

	return { message: args.map(formatLogArg).join(" ") };
}

function formatLogArg(arg: unknown): string {
	if (typeof arg === "string") {
		return arg;
	}
	if (arg === undefined) {
		return "undefined";
	}
	if (arg === null) {
		return "null";
	}
	if (arg instanceof Error) {
		return arg.stack ?? `${arg.name}: ${arg.message}`;
	}
	try {
		const serialized = JSON.stringify(arg);
		// JSON.stringify returns undefined for unsupported values (functions,
		// symbols) and "{}" for objects with no enumerable own properties
		// (e.g. Map, Set, class instances). Fall back to String(arg) so the
		// log carries something useful instead of a bare "{}".
		if (serialized === undefined || serialized === "{}") {
			const stringified = String(arg);
			return stringified === "[object Object]" ? "{}" : stringified;
		}
		return serialized;
	} catch {
		return String(arg);
	}
}

/**
 * Normalize a log message to ensure it is a UnifiedLogMessage object.
 * Handles all possible shapes from the database: raw arrays, bare strings,
 * primitives, or already-formatted objects. Always returns a {} object.
 *
 * @param message - The raw message value from the database (may be array, string, object, or primitive)
 * @returns A properly structured UnifiedLogMessage (always a {} object)
 */
export function normalizeLogMessage(message: unknown): UnifiedLogMessage {
	if (message === null || message === undefined) {
		return {};
	}
	// Raw arrays from old data or direct console.log capture
	if (Array.isArray(message)) {
		return formatToUnifiedLog(message);
	}
	// Bare strings
	if (typeof message === "string") {
		return { message };
	}
	// Objects - check if already a valid UnifiedLogMessage shape
	if (typeof message === "object") {
		const obj = message as Record<string, unknown>;
		if ("message" in obj || "payload" in obj || "http" in obj) {
			return message as UnifiedLogMessage;
		}
		// Unknown object shape (e.g. legacy data) - store as payload
		return { payload: message };
	}
	// Bare primitives (number, boolean, etc.)
	return { message: String(message) };
}

/**
 * Maximum stored length, in characters, of a log `message` string or a
 * serialized `payload`. A single console.log of a very large value can
 * otherwise balloon queue and storage usage (entries over 100KB have been
 * observed in production).
 */
export const MAX_LOG_FIELD_CHARS = 16384;

export const LOG_TRUNCATION_SUFFIX = "… [truncated]";

/**
 * Parse a log line cap from an env var value. Missing, non-numeric, or
 * negative values fall back to MAX_LOG_FIELD_CHARS; 0 means unlimited.
 */
export function resolveMaxLogLineChars(raw: string | undefined): number {
	const parsed = raw?.trim() ? Number(raw) : Number.NaN;
	if (!Number.isFinite(parsed) || parsed < 0) {
		return MAX_LOG_FIELD_CHARS;
	}
	return Math.floor(parsed);
}

/**
 * Cut a string to at most maxChars UTF-16 code units plus the truncation
 * suffix, backing off one unit rather than splitting a surrogate pair (a lone
 * surrogate is rejected by Postgres jsonb).
 */
export function truncateLogString(value: string, maxChars: number): string {
	if (value.length <= maxChars) {
		return value;
	}
	const lastCode = value.charCodeAt(maxChars - 1);
	const end =
		lastCode >= 0xd800 && lastCode <= 0xdbff ? maxChars - 1 : maxChars;
	return value.slice(0, end) + LOG_TRUNCATION_SUFFIX;
}

/**
 * Cap the size of a UnifiedLogMessage before it is queued or stored.
 * Oversized `message` strings are cut at maxFieldChars; oversized payloads
 * are replaced by their truncated JSON serialization. A maxFieldChars of 0
 * disables truncation.
 */
export function truncateUnifiedLogMessage(
	message: UnifiedLogMessage,
	maxFieldChars = MAX_LOG_FIELD_CHARS,
): UnifiedLogMessage {
	if (maxFieldChars === 0) {
		return message;
	}

	let result = message;

	if (
		typeof result.message === "string" &&
		result.message.length > maxFieldChars
	) {
		result = {
			...result,
			message: truncateLogString(result.message, maxFieldChars),
		};
	}

	if (result.payload !== undefined) {
		let serialized: string | undefined;
		if (typeof result.payload === "string") {
			serialized = result.payload;
		} else {
			try {
				serialized = JSON.stringify(result.payload);
			} catch {
				serialized = String(result.payload);
			}
		}
		if (serialized !== undefined && serialized.length > maxFieldChars) {
			result = {
				...result,
				payload: truncateLogString(serialized, maxFieldChars),
			};
		}
	}

	return result;
}

/**
 * Extracts a displayable string message from a UnifiedLogMessage.
 * Also handles raw array messages that haven't been normalized yet.
 *
 * Shows both message and payload when both are present, so all
 * console.log arguments are visible.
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

	const parts: string[] = [];

	if (normalized.message !== undefined) {
		parts.push(normalized.message);
	}

	if (normalized.payload !== undefined && normalized.payload !== null) {
		const payloadStr =
			typeof normalized.payload === "string"
				? normalized.payload
				: JSON.stringify(normalized.payload);
		parts.push(payloadStr);
	}

	if (parts.length > 0) {
		return parts.join(" ");
	}

	return "";
}
