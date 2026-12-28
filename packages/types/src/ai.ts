type AiGatewayMetadataValue = number | string | boolean | null;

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
	metadata?: Record<string, AiGatewayMetadataValue>;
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
	extraHeaders?: Record<string, string>;
}

export interface AiGateway {
	run: (request: unknown | unknown[]) => Promise<Response>;
}

export interface Ai {
	aiGatewayLogId: string | null;
	delegate: (input: AiDelegationOptions) => Promise<AiDelegationResult>;
	revoke: (grantId: string) => Promise<AiRevocationResult>;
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

export interface AiDelegationOptions {
	tenantId: string;
	taskId: string;
	models: string[];
	ttlSeconds: number;
	maxRequests?: number;
	rate?: { requests: number; windowSeconds: number };
}

export interface AiDelegationResult {
	token: string;
	grantId: string;
	expiresAt: number;
}

export interface AiRevocationResult {
	revoked: true;
	/**
	 * Requests the grant admitted. Final: no request is admitted after the
	 * revocation. Absent when the platform did not report a usable count.
	 */
	requestCount?: number;
}
