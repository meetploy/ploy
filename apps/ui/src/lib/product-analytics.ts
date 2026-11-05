"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useAppConfig } from "@/lib/config";

import type { paths } from "@/lib/api/v1";

export type EventSchema = ProductAnalyticsConfig["eventSchemas"][number];

export type ProductAnalyticsConfig =
	paths["/projects/{projectId}/product-analytics/config"]["get"]["responses"][200]["content"]["application/json"];

export type ProductEvent = EventPage["events"][number];

export type EventPage =
	paths["/projects/{projectId}/product-analytics/events"]["get"]["responses"][200]["content"]["application/json"];

export type ProductOverview =
	paths["/projects/{projectId}/product-analytics/overview"]["get"]["responses"][200]["content"]["application/json"];

export type AnalyticsKey =
	paths["/projects/{projectId}/product-analytics/keys"]["get"]["responses"][200]["content"]["application/json"]["keys"][number];

export type AnalyticsDimension = DimensionBreakdown["dimension"];

export type DimensionBreakdown =
	paths["/projects/{projectId}/product-analytics/dimensions"]["get"]["responses"][200]["content"]["application/json"];

export interface AnalyticsWindow {
	start: string;
	end: string;
}

export function useProductAnalytics(projectId: string) {
	const { apiUrl } = useAppConfig();
	return async function request<T>(
		resource: string,
		options: {
			method?: "GET" | "POST" | "PUT" | "DELETE";
			body?: unknown;
			query?: Record<string, string | number>;
		} = {},
	): Promise<T> {
		const url = new URL(
			`${apiUrl}/projects/${encodeURIComponent(projectId)}/product-analytics/${resource}`,
		);
		for (const [key, value] of Object.entries(options.query ?? {})) {
			url.searchParams.set(key, String(value));
		}
		const response = await fetch(url, {
			method: options.method ?? "GET",
			credentials: "include",
			headers:
				options.body === undefined
					? undefined
					: { "Content-Type": "application/json" },
			body:
				options.body === undefined ? undefined : JSON.stringify(options.body),
		});
		if (!response.ok) {
			const failure: unknown = await response.json().catch(() => null);
			const message =
				failure &&
				typeof failure === "object" &&
				"message" in failure &&
				typeof failure.message === "string"
					? failure.message.slice(0, 300)
					: `Analytics request failed (${String(response.status)}). Check your access and try again.`;
			throw new Error(message);
		}
		return (await response.json()) as T;
	};
}

export function useProductQuery<T>(
	projectId: string,
	resource: string,
	query: Record<string, string | number> = {},
	options: { enabled?: boolean; refetchInterval?: number | false } = {},
) {
	const request = useProductAnalytics(projectId);
	return useQuery({
		queryKey: ["product-analytics", projectId, resource, query],
		queryFn: () => request<T>(resource, { query }),
		...options,
	});
}

export function useProductSearch<T>(
	projectId: string,
	resource: string,
	body: Record<string, string | number>,
) {
	const request = useProductAnalytics(projectId);
	return useQuery({
		queryKey: ["product-analytics", projectId, resource, body],
		queryFn: () => request<T>(resource, { method: "POST", body }),
	});
}

export function useProductMutation<T, Input>(
	projectId: string,
	resource: string,
	method: "POST" | "PUT" | "DELETE",
) {
	const request = useProductAnalytics(projectId);
	const client = useQueryClient();
	return useMutation({
		mutationFn: (body: Input) => request<T>(resource, { method, body }),
		onSuccess: () =>
			client.invalidateQueries({ queryKey: ["product-analytics", projectId] }),
	});
}
