export interface DeploymentStatusContext {
	deploymentId: string;
	projectId: string;
	commitSha: string;
	branch: string;
	environmentUrl?: string;
}

/**
 * Mirrors a deployment's lifecycle to the source provider (GitHub
 * deployments, commit statuses, PR comments). Ploy Git has none.
 */
export interface DeploymentStatusReporter {
	onStart: (context: DeploymentStatusContext) => Promise<void>;
	onSuccess: (context: DeploymentStatusContext) => Promise<void>;
	onFailure: (
		context: DeploymentStatusContext,
		errorMessage: string,
	) => Promise<void>;
	onTimeout: (context: DeploymentStatusContext) => Promise<void>;
}

export const noopReporter: DeploymentStatusReporter = {
	async onStart() {},
	async onSuccess() {},
	async onFailure() {},
	async onTimeout() {},
};
