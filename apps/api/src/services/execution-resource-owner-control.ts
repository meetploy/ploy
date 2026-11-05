import {
	getSandboxAuthToken,
	getSandboxServiceBaseUrl,
} from "@/lib/sandbox-service-client.js";

export async function requestResourceOwnerControl(
	owner: { organizationId: string; projectId: string },
	action: "inspect" | "certification" | "pin-metadata",
	bindingId?: string,
): Promise<unknown> {
	const token = getSandboxAuthToken();
	if (!token) {
		throw Error("RESOURCE_OWNER_SERVICE_UNAVAILABLE");
	}
	const response = await fetch(
		`${getSandboxServiceBaseUrl()}/v1/sandboxes/_private_execution/resource-owner/${action}`,
		{
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ ...owner, ...(bindingId ? { bindingId } : {}) }),
			redirect: "error",
			signal: AbortSignal.timeout(15000),
		},
	);
	if (!response.ok || !response.body) {
		throw Error("RESOURCE_OWNER_SERVICE_UNAVAILABLE");
	}
	const reader = response.body.getReader(),
		chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const next = await reader.read();
			if (next.done) {
				break;
			}
			size += next.value.byteLength;
			if (size > 262144) {
				await reader.cancel();
				throw Error("RESOURCE_OWNER_SERVICE_UNAVAILABLE");
			}
			chunks.push(next.value);
		}
		return JSON.parse(
			new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
		);
	} catch {
		throw Error("RESOURCE_OWNER_SERVICE_UNAVAILABLE");
	} finally {
		reader.releaseLock();
	}
}
