export function buildTrustedDeploymentHeaders(source: {
	sourceProjectId?: string | null;
	sourceDeploymentId?: string | null;
}): Record<string, string> {
	if (!source.sourceProjectId || !source.sourceDeploymentId) {
		return {};
	}

	return {
		"X-Ploy-Project-Id": source.sourceProjectId,
		"X-Ploy-Deployment-Id": source.sourceDeploymentId,
	};
}
