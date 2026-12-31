import { SANDBOX_GUARDS } from "@meetploy/shared";
import {
	getSandboxServiceBaseUrl,
	requestSandbox,
} from "@meetploy/tools/sandbox-control";

import { httpClient } from "./http-client.js";

import type { SandboxGuard } from "@meetploy/shared";

export { getSandboxServiceBaseUrl };

/**
 * Long static shared secret the API presents to the sandbox control plane
 * (Authorization: Bearer). The control plane trusts the API's scope when this
 * matches, which is what lets the port stay reachable without an IP firewall.
 */
export function getSandboxAuthToken(): string | undefined {
	const token = process.env.SANDBOX_AUTH_TOKEN;
	return token && token.trim().length > 0 ? token.trim() : undefined;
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
	return await requestSandbox(externalId, action, body, {
		token: token ?? "",
		transport: httpClient,
		throwOnError: false,
	});
}

/**
 * The operator guards that the instance of the sandbox service which answers
 * supports; none for one from before guards. Throws if there is no answer.
 */
export async function fetchSandboxGuards(): Promise<SandboxGuard[]> {
	const response = await httpClient(
		`${getSandboxServiceBaseUrl()}/v1/sandboxes/capabilities`,
		{ method: "GET", signal: AbortSignal.timeout(10_000) },
	);
	if (!response.ok) {
		throw new Error(
			`Sandbox capabilities failed with status ${String(response.status)}`,
		);
	}
	const { guards } = (await response.json()) as { guards?: unknown };
	return SANDBOX_GUARDS.filter(
		(guard) => Array.isArray(guards) && guards.includes(guard),
	);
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
		const token = getSandboxAuthToken();
		const response = await httpClient(url, {
			method: "POST",
			body: { ids },
			headers: token ? { Authorization: `Bearer ${token}` } : undefined,
		});
		if (!response.ok) {
			return new Set();
		}
		const data = (await response.json()) as { active?: string[] };
		return new Set(data.active ?? []);
	} catch {
		return new Set();
	}
}
