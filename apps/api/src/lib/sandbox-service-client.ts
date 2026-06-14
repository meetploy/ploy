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
): Promise<Response> {
	const url = `${getSandboxServiceBaseUrl()}/v1/sandboxes/${encodeURIComponent(
		externalId,
	)}/${action}`;
	return await httpClient(url, { method: "POST", body });
}
