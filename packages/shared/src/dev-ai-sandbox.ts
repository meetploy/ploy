export const DEV_AI_SANDBOX_DEPLOYMENT_URL_PREFIX = "ploy-dev-ai-";

export function isDevAiSandboxProject(project: {
	deploymentUrl: string | null;
}): boolean {
	return (
		typeof project.deploymentUrl === "string" &&
		project.deploymentUrl.startsWith(DEV_AI_SANDBOX_DEPLOYMENT_URL_PREFIX)
	);
}
