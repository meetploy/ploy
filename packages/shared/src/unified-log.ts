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
 *
 * Only one of these fields is required.
 */
export interface UnifiedLogMessage {
	message?: string;
	payload?: unknown;
	http?: HttpLogData;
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
