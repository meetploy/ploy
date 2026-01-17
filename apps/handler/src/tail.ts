import { formatError } from "@/error.js";

import { shouldLogRequest } from "@meetploy/shared";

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

export default {
	async tail(events: TraceEvent[], env: Env) {
		for (const event of events) {
			// Extract request URL if available
			const requestUrl = event.event?.request?.url;
			if (!requestUrl) {
				continue;
			}

			if (!shouldLogRequest(requestUrl)) {
				// Skip internal requests, localhost, and IP addresses
				continue;
			}

			// Calculate wall time from logs if not provided by the runtime
			const calculatedWallTime = calculateWallTimeFromLogs(event);

			// Send logs to internal API
			try {
				// Filter out internal timing markers from user-visible logs
				const filteredLogs = (event.logs || []).filter((log) => {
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
					})) || []),
				];

				// Create a plain object copy to avoid serialization issues
				// Parse and stringify to ensure all nested objects are serializable
				const eventWithExceptions: TraceEvent = JSON.parse(
					JSON.stringify({
						logs,
						eventTimestamp: event.eventTimestamp,
						event: event.event,
						outcome: event.outcome,
						scriptName: event.scriptName,
						wallTime: calculatedWallTime,
						cpuTime: event.cpuTime,
						truncated: event.truncated,
						executionModel: event.executionModel,
					}),
				);

				await env.internal.fetch("http://internal/logs/ingest", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						url: requestUrl,
						event: eventWithExceptions,
					}),
				});
			} catch (error) {
				const formattedError = formatError(error);
				// eslint-disable-next-line no-console
				console.error("Failed to send logs to internal API", formattedError);
			}

			// Send request log to internal API
			if (event.event?.request) {
				try {
					const requestHeaders = event.event.request.headers || {};
					const origin =
						requestHeaders["origin"] ||
						requestHeaders["Origin"] ||
						requestHeaders["referer"] ||
						requestHeaders["Referer"];
					const userAgent =
						requestHeaders["user-agent"] || requestHeaders["User-Agent"];

					await env.internal.fetch("http://internal/requests/ingest", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
						},
						body: JSON.stringify({
							url: requestUrl,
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
						"Failed to send request log to internal API",
						formattedError,
					);
				}
			}
		}
	},
};
