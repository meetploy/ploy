import { DEV_AI_SANDBOX_DEPLOYMENT_URL_PREFIX } from "@meetploy/shared";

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
