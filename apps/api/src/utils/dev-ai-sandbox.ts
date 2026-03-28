const DEV_AI_SANDBOX_DEPLOYMENT_URL_PREFIX = "ploy-dev-ai-";

export const DEV_AI_SANDBOX_NAME = "Ploy Local Dev AI";
export const DEV_AI_SANDBOX_DESCRIPTION =
	"Internal sandbox used for local development AI traffic.";
export const DEV_AI_SANDBOX_BRANCH = "local-dev";
export const DEV_AI_SANDBOX_COMMIT_SHA = "local-dev";
export const DEV_AI_SANDBOX_COMMIT_MESSAGE =
	"Ploy local development AI sandbox";

export function getDevAiSandboxDeploymentUrl(organizationId: string): string {
	return `${DEV_AI_SANDBOX_DEPLOYMENT_URL_PREFIX}${organizationId.toLowerCase()}`;
}

export function getDevAiSandboxDeploymentInstanceUrl(
	projectDeploymentUrl: string,
): string {
	return `${projectDeploymentUrl}--${DEV_AI_SANDBOX_BRANCH}`;
}

export function isDevAiSandboxProject(project: {
	deploymentUrl: string | null;
}): boolean {
	return (
		typeof project.deploymentUrl === "string" &&
		project.deploymentUrl.startsWith(DEV_AI_SANDBOX_DEPLOYMENT_URL_PREFIX)
	);
}
