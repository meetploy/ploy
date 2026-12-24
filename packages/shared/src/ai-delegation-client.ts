export interface AIDelegationRequest {
	tenantId: string;
	taskId: string;
	models: string[];
	ttlSeconds: number;
	maxRequests?: number;
	rate?: { requests: number; windowSeconds: number };
}
export interface AIDelegationResult {
	token: string;
	grantId: string;
	expiresAt: number;
}
export interface AIRevocationResult {
	revoked: true;
	/** Requests the grant admitted; final. Absent if the platform sent no usable count. */
	requestCount?: number;
}

// Closure-free so the same client runs inside generated workerd runtime modules.
export function createAIDelegationClient(
	service: { fetch: (url: string, init: RequestInit) => Promise<Response> },
	baseUrl: string,
	token: string,
) {
	const transport = {
		async call(path: string, input: unknown): Promise<Record<string, unknown>> {
			const base = baseUrl.replace(/\/?v1\/?$/, "/");
			const response = await service.fetch(
				new URL(path, base.endsWith("/") ? base : base + "/").toString(),
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer " + token,
					},
					body: JSON.stringify(input),
				},
			);
			if (!response.ok) {
				await response.body?.cancel();
				throw new Error(
					"AI delegation request failed with status " + String(response.status),
				);
			}
			const result: unknown = await response.json();
			if (!result || typeof result !== "object" || Array.isArray(result)) {
				throw new Error("Invalid AI delegation response");
			}
			return result as Record<string, unknown>;
		},
	};
	return {
		async delegate(input: AIDelegationRequest): Promise<AIDelegationResult> {
			const result = await transport.call("delegate", input);
			if (
				typeof result.token !== "string" ||
				!result.token ||
				typeof result.grantId !== "string" ||
				!result.grantId ||
				typeof result.expiresAt !== "number" ||
				!Number.isFinite(result.expiresAt)
			) {
				throw new Error("Invalid AI delegation response");
			}
			return {
				token: result.token,
				grantId: result.grantId,
				expiresAt: result.expiresAt,
			};
		},
		async revoke(grantId: string): Promise<AIRevocationResult> {
			const result = await transport.call("delegate/revoke", { grantId });
			if (result.revoked !== true) {
				throw new Error("Invalid AI revocation response");
			}
			const requestCount = result.requestCount;
			return typeof requestCount === "number" &&
				Number.isSafeInteger(requestCount) &&
				requestCount >= 0
				? { revoked: true, requestCount }
				: { revoked: true };
		},
	};
}

export const AI_DELEGATION_RUNTIME_CODE = `const __ployInitializeAiDelegation = ${createAIDelegationClient.toString()};`;
