/**
 * How the worker binding asked for `destroy` and `inspect` and read the answers
 * before `deletionState()` existed. Deployments keep the binding they were built
 * with, so this copy stays as it is.
 */
export const BINDING_BEFORE_DELETION_STATE = `
function __ploySandboxEndpoint(serviceUrl, id, action) {
	const base = serviceUrl.endsWith("/") ? serviceUrl : serviceUrl + "/";
	return base + "v1/sandboxes/" + encodeURIComponent(id) + "/" + action;
}

async function __ploySandboxCall(service, serviceUrl, id, action, body, scope, token) {
	const headers = { "Content-Type": "application/json" };
	if (token) {
		headers["Authorization"] = "Bearer " + token;
	}
	const response = await service.fetch(__ploySandboxEndpoint(serviceUrl, id, action), {
		method: "POST",
		headers: headers,
		body: JSON.stringify({ scope: scope, ...body }),
	});
	if (!response.ok) {
		const text = await response.text();
		throw new Error(
			"Sandbox " + action + " failed (status " + String(response.status) + "): " + (text || "no body"),
		);
	}
	return response;
}

export function initializeSandbox(bindingName, service, serviceUrl, scopeBase, token) {
	return {
		get(id) {
			const scope = {
				organizationId: scopeBase.organizationId,
				projectId: scopeBase.projectId,
				deploymentId: scopeBase.deploymentId,
				bindingName: bindingName,
				externalId: id,
			};
			return {
				id: id,
				async inspect(options) {
					const r = await __ploySandboxCall(service, serviceUrl, id, "inspect", {
						processId: options?.processId,
						markerPath: options?.markerPath,
						run: options?.run,
					}, scope, token);
					return await r.json();
				},
				async destroy() {
					await __ploySandboxCall(service, serviceUrl, id, "destroy", {}, scope, token);
				},
			};
		},
	};
}
`;
