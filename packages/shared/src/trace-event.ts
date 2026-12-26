export interface TraceEvent {
	logs?: {
		level: string;
		message: unknown[];
		timestamp: number;
	}[];
	exceptions?: {
		name: string;
		message: string;
		timestamp: number;
		stack?: string;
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
			/** Bytes the worker read from the request body (Ploy's workerd build). */
			bodySize?: number;
		};
		response?: {
			status?: number;
			/** Bytes the worker wrote to the response body (Ploy's workerd build). */
			bodySize?: number;
			/** The response's Content-Type header (Ploy's workerd build). */
			contentType?: string;
		};
	};
	outcome?: string;
	scriptName?: string | null;
	/** Named entrypoint the event invoked; absent for the default export. */
	entrypoint?: string | null;
	wallTime?: number;
	cpuTime?: number;
	truncated?: boolean;
	executionModel?: string;
	/** What the worker published with `node:diagnostics_channel`. */
	diagnosticsChannelEvents?: { channel: string; message: unknown }[];
}
