import type { CacheBinding, CacheSetOptions } from "@meetploy/types";

export function createDevCache(
	cacheName: string,
	apiUrl: string,
): CacheBinding {
	async function request(
		action: "get" | "set",
		payload: Record<string, unknown>,
	) {
		const endpoint = `${apiUrl}/cache/${action}`;
		let response: Response;
		try {
			response = await fetch(endpoint, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ cacheName, ...payload }),
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(
				`Cache ${action} failed while calling ${endpoint}: ${message}`,
				{
					cause: error,
				},
			);
		}
		if (!response.ok) {
			const errorText = await response.text();
			throw new Error(
				`Cache ${action} failed (status ${response.status} ${response.statusText}) from ${endpoint}: ${errorText || "empty response body"}`,
			);
		}
		return response;
	}

	return {
		async get(key: string): Promise<string | null> {
			const response = await request("get", { key });
			const result = (await response.json()) as { value?: string | null };
			return result.value ?? null;
		},
		async set(
			key: string,
			value: string,
			options?: CacheSetOptions,
		): Promise<void> {
			await request("set", { key, value, ttl: options?.ttl ?? null });
		},
	};
}
