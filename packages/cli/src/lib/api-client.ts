/**
 * Typed API Client for Ploy CLI
 *
 * Uses auto-generated types from the OpenAPI schema.
 * Run `pnpm generate` in packages/cli to regenerate types.
 *
 * Authentication is handled via (in order of precedence):
 * 1. PLOY_API_TOKEN environment variable
 * 2. PLOY_API_KEY environment variable
 * 3. Stored credentials from 'ploy login' (~/.ploy/config.json)
 *
 * API base URL can be configured via:
 * - PLOY_API_URL environment variable (defaults to https://api.meetploy.com)
 */

import createClient from "openapi-fetch";

import { getAuthToken as getStoredAuthToken, getApiUrl } from "./config.js";

import type { paths } from "./api/v1.js";

export class ApiClientError extends Error {
	public constructor(
		message: string,
		public status: number,
		public code?: string,
	) {
		super(message);
		this.name = "ApiClientError";
	}
}

async function requireAuthToken(): Promise<string> {
	const token = await getStoredAuthToken();
	if (!token) {
		console.error("Error: Authentication required");
		console.error("");
		console.error("Please authenticate using one of the following methods:");
		console.error("");
		console.error("  1. Run 'ploy auth login' to authenticate via browser");
		console.error("");
		console.error("  2. Set an environment variable:");
		console.error("     PLOY_API_TOKEN - Your Ploy API token");
		console.error("     PLOY_API_KEY   - Your Ploy API key");
		console.error("");
		process.exit(1);
	}
	return token;
}

// Create the typed client
let clientInstance: ReturnType<typeof createClient<paths>> | null = null;

async function getClient() {
	if (!clientInstance) {
		const baseUrl = await getApiUrl();
		const token = await requireAuthToken();

		clientInstance = createClient<paths>({
			baseUrl,
			headers: {
				Authorization: `Bearer ${token}`,
				"User-Agent": "ploy-cli/1.0.0",
			},
		});
	}
	return clientInstance;
}

// Reset client (useful when auth changes)
export function resetApiClient() {
	clientInstance = null;
}

// Helper to extract error message from API response
function extractErrorMessage(error: unknown): string {
	if (typeof error === "object" && error !== null) {
		const err = error as Record<string, unknown>;
		if (typeof err.message === "string") {
			return err.message;
		}
		if (typeof err.error === "string") {
			return err.error;
		}
		if (typeof err.error_description === "string") {
			return err.error_description;
		}
		return JSON.stringify(error);
	}
	return String(error);
}

// Export the typed client for direct use
export async function getApiClient() {
	return await getClient();
}

// Export types from the generated schema
export type { paths };

// Re-export common response types for convenience
export type DeploymentResponse =
	paths["/deployments/{deploymentId}"]["get"]["responses"]["200"]["content"]["application/json"];
export type DeploymentsListResponse =
	paths["/deployments"]["get"]["responses"]["200"]["content"]["application/json"];
export type DeploymentsByOrgResponse =
	paths["/deployments/by-org/{orgId}"]["get"]["responses"]["200"]["content"]["application/json"];
export type DeploymentLogsResponse =
	paths["/deployments/{deploymentId}/logs"]["get"]["responses"]["200"]["content"]["application/json"];
export type RetryDeploymentResponse =
	paths["/deployments/{deploymentId}/retry"]["post"]["responses"]["200"]["content"]["application/json"];

// Convenience wrapper that handles errors consistently
export const api = {
	async get<P extends keyof paths>(
		path: P,
		options?: {
			params?: {
				path?: Record<string, string>;
				query?: Record<string, string | number | undefined>;
			};
		},
	) {
		const client = await getClient();

		// Filter out undefined values from query params
		const filteredOptions = options?.params?.query
			? {
					params: {
						...options.params,
						query: Object.fromEntries(
							Object.entries(options.params.query).filter(
								([, v]) => v !== undefined,
							),
						),
					},
				}
			: options;

		const response = await (client.GET as any)(path, filteredOptions);

		if (response.error) {
			throw new ApiClientError(
				extractErrorMessage(response.error),
				response.response?.status || 500,
			);
		}

		return response.data;
	},

	async post<P extends keyof paths>(
		path: P,
		options?: {
			params?: {
				path?: Record<string, string>;
				query?: Record<string, string | number | undefined>;
			};
			body?: unknown;
		},
	) {
		const client = await getClient();
		const response = await (client.POST as any)(path, options);

		if (response.error) {
			throw new ApiClientError(
				extractErrorMessage(response.error),
				response.response?.status || 500,
			);
		}

		return response.data;
	},
};
