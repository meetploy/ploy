interface Env {
	internal: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
}

export default {
	async tail(events: TraceEvent[], env: Env) {
		console.log("events", JSON.stringify(events));

		for (const event of events) {
			if (event.logs && event.logs.length > 0) {
				for (const log of event.logs) {
					console.log(log);
				}
			}

			// Extract request URL if available
			const requestUrl = event.event?.request?.url;
			if (!requestUrl) {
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
				console.error("Failed to send logs to internal API", error);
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
					console.error("Failed to send request log to internal API", error);
				}
			}
		}
	},
};

interface TraceEvent {
	logs?: {
		level: string;
		message: unknown[];
		timestamp: number;
	}[];
	exceptions?: {
		name: string;
		message: string;
		timestamp: number;
	}[];
	eventTimestamp?: number;
	event?: {
		request?: {
			url: string;
			method: string;
			headers?: Record<string, string>;
			cf?: {
				clientIp?: string;
			};
		};
		response?: {
			status?: number;
		};
	};
	outcome?: string;
	scriptName?: string;
	wallTime?: number;
	cpuTime?: number;
}
