import { shouldLogRequest } from "@ploy/shared";

import type { TraceEvent } from "@ploy/shared";

interface Env {
	internal: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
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

			// Send logs to internal API
			try {
				await env.internal.fetch("http://internal/logs/ingest", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						url: requestUrl,
						event,
					}),
				});
			} catch (error) {
				// eslint-disable-next-line no-console
				console.error("Failed to send logs to internal API", { error });
			}

			// Send request log to internal API
			if (event.event?.request) {
				try {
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
							wallTime: event.wallTime,
							cpuTime: event.cpuTime,
							outcome: event.outcome,
							eventTimestamp: event.eventTimestamp,
						}),
					});
				} catch (error) {
					// eslint-disable-next-line no-console
					console.error("Failed to send request log to internal API", {
						error,
					});
				}
			}
		}
	},
};
