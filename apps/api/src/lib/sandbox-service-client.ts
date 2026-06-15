import { httpClient } from "./http-client.js";

const DEFAULT_SANDBOX_SERVICE_URL = "http://localhost:4006";

export function getSandboxServiceBaseUrl(
	configured = process.env.SANDBOX_URL,
): string {
	if (configured && configured.trim().length > 0) {
		return configured.trim().replace(/\/$/, "");
	}
	return DEFAULT_SANDBOX_SERVICE_URL;
}

/**
 * POST to the sandbox control plane (apps/sandbox) for a given sandbox action,
 * e.g. "launch", "stop", "destroy", "env".
 */
export async function postToSandboxService(
	externalId: string,
	action: string,
	body: Record<string, unknown>,
	token?: string,
): Promise<Response> {
	const url = `${getSandboxServiceBaseUrl()}/v1/sandboxes/${encodeURIComponent(
		externalId,
	)}/${action}`;
	return await httpClient(url, {
		method: "POST",
		body,
		headers: token ? { Authorization: `Bearer ${token}` } : undefined,
	});
}

/**
 * Ask the control plane which of the given sandbox ids have a command in flight
 * right now. Best-effort: returns an empty set if the service is unreachable so
 * listing still works (everything just shows as idle).
 */
export async function fetchActiveSandboxIds(
	ids: string[],
): Promise<Set<string>> {
	if (ids.length === 0) {
		return new Set();
	}
	try {
		const url = `${getSandboxServiceBaseUrl()}/v1/sandboxes/active`;
		const response = await httpClient(url, { method: "POST", body: { ids } });
		if (!response.ok) {
			return new Set();
		}
		const data = (await response.json()) as { active?: string[] };
		return new Set(data.active ?? []);
	} catch {
		return new Set();
	}
}
