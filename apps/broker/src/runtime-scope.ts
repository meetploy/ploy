export function applyRuntimeResourceScope(
	payload: Record<string, unknown>,
	scope: {
		organizationId: string;
		projectId: string;
		deploymentId: string;
		deploymentHost: string;
		resourceId: string;
		resourceName: string;
		resourceIdField: string;
		resourceNameField: string;
	},
): Record<string, unknown> {
	return {
		...payload,
		organizationId: scope.organizationId,
		projectId: scope.projectId,
		sourceProjectId: scope.projectId,
		sourceDeploymentId: scope.deploymentId,
		deploymentHost: scope.deploymentHost,
		[scope.resourceIdField]: scope.resourceId,
		[scope.resourceNameField]: scope.resourceName,
	};
}

export function resolveRuntimeDeploymentHost(
	runtimeHost: string | undefined,
	canonicalHost: string,
): string {
	if (
		runtimeHost &&
		runtimeHost.length <= 253 &&
		/^[A-Za-z0-9.-]+$/.test(runtimeHost) &&
		!runtimeHost.startsWith(".") &&
		!runtimeHost.endsWith(".")
	) {
		return runtimeHost.toLowerCase();
	}

	return canonicalHost;
}

export function extractRuntimeAction(pathname: string): string {
	return pathname.split("/").filter(Boolean).slice(7).join("/");
}
