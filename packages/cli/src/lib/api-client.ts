/**
 * API Client for Ploy CLI
 *
 * Authentication is handled via (in order of precedence):
 * 1. PLOY_API_TOKEN environment variable
 * 2. PLOY_API_KEY environment variable
 * 3. Stored credentials from 'ploy login' (~/.ploy/config.json)
 *
 * API base URL can be configured via:
 * - PLOY_API_URL environment variable (defaults to https://api.meetploy.com)
 */

import { getAuthToken as getStoredAuthToken, getApiUrl } from "./config.js";

export interface ApiClientConfig {
	baseUrl?: string;
	token?: string;
}

export interface ApiError {
	message: string;
	status: number;
	code?: string;
}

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

async function getAuthToken(): Promise<string> {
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

async function getBaseUrl(): Promise<string> {
	return await getApiUrl();
}

export async function apiRequest<T>(
	method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH",
	path: string,
	options?: {
		body?: unknown;
		params?: Record<string, string | number | undefined>;
		token?: string;
		baseUrl?: string;
	},
): Promise<T> {
	const token = options?.token || (await getAuthToken());
	const baseUrl = options?.baseUrl || (await getBaseUrl());

	// Build URL with query params
	const url = new URL(path, baseUrl);
	if (options?.params) {
		for (const [key, value] of Object.entries(options.params)) {
			if (value !== undefined) {
				url.searchParams.set(key, String(value));
			}
		}
	}

	const headers: Record<string, string> = {
		Authorization: `Bearer ${token}`,
		"Content-Type": "application/json",
		"User-Agent": "ploy-cli/1.0.0",
	};

	const fetchOptions: RequestInit = {
		method,
		headers,
	};

	if (options?.body && method !== "GET") {
		fetchOptions.body = JSON.stringify(options.body);
	}

	const response = await fetch(url.toString(), fetchOptions);

	if (!response.ok) {
		let errorMessage = `API request failed with status ${response.status}`;
		let errorCode: string | undefined;

		try {
			const errorBody = (await response.json()) as {
				message?: string;
				error?: string;
				code?: string;
			};
			errorMessage = errorBody.message || errorBody.error || errorMessage;
			errorCode = errorBody.code;
		} catch {
			// Failed to parse error body, use default message
		}

		throw new ApiClientError(errorMessage, response.status, errorCode);
	}

	// Handle empty responses
	const contentType = response.headers.get("content-type");
	if (
		!contentType ||
		!contentType.includes("application/json") ||
		response.status === 204
	) {
		return {} as T;
	}

	return await (response.json() as Promise<T>);
}

// Convenience methods
export const api = {
	get: <T>(
		path: string,
		params?: Record<string, string | number | undefined>,
	) => apiRequest<T>("GET", path, { params }),

	post: <T>(path: string, body?: unknown) =>
		apiRequest<T>("POST", path, { body }),

	put: <T>(path: string, body?: unknown) =>
		apiRequest<T>("PUT", path, { body }),

	patch: <T>(path: string, body?: unknown) =>
		apiRequest<T>("PATCH", path, { body }),

	delete: <T>(path: string) => apiRequest<T>("DELETE", path),
};
