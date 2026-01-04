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
		};
		response?: {
			status?: number;
		};
	};
	outcome?: string;
	scriptName?: string | null;
	wallTime?: number;
	cpuTime?: number;
	truncated?: boolean;
	executionModel?: string;
	diagnosticsChannelEvents?: unknown[];
}
