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
		};
	};
	outcome?: string;
	scriptName?: string;
}
