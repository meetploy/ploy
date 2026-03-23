/**
 * AI binding types modelled after Cloudflare's Workers AI binding.
 */

export interface AiGatewayRetries {
	maxAttempts?: 1 | 2 | 3 | 4 | 5;
	retryDelayMs?: number;
	backoff?: "constant" | "linear" | "exponential";
}

export interface AiGatewayOptions {
	id: string;
	cacheKey?: string;
	cacheTtl?: number;
	skipCache?: boolean;
	metadata?: Record<string, number | string | boolean | null | bigint>;
	collectLog?: boolean;
	eventId?: string;
	requestTimeoutMs?: number;
	retries?: AiGatewayRetries;
}

export interface AiRunOptions {
	queueRequest?: boolean;
	websocket?: boolean;
	tags?: string[];
	gateway?: AiGatewayOptions;
	returnRawResponse?: boolean;
	prefix?: string;
	extraHeaders?: object;
}

export interface AiGateway {
	run: (request: unknown | unknown[]) => Promise<Response>;
}

export interface Ai {
	aiGatewayLogId: string | null;
	gateway: (gatewayId: string) => AiGateway;
	run: ((
		model: string,
		inputs: Record<string, unknown> & { stream: true },
		options?: AiRunOptions,
	) => Promise<ReadableStream>) &
		((
			model: string,
			inputs: Record<string, unknown>,
			options: AiRunOptions &
				({ returnRawResponse: true } | { websocket: true }),
		) => Promise<Response>) &
		(<T = unknown>(
			model: string,
			inputs: Record<string, unknown>,
			options?: AiRunOptions,
		) => Promise<T>);
}
