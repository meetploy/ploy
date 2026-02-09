/**
 * Common types for the extension system
 */

export interface DatabaseBinding {
	bindingName: string;
	databaseId: string;
}

export interface QueueBinding {
	bindingName: string;
	queueId: string;
	queueName: string;
}

export interface WorkflowBinding {
	bindingName: string;
	workflowId: string;
	workflowName: string;
}

export interface AuthBinding {
	bindingName: string;
	databaseId: string;
	jwtSecret: string;
}

export interface ResolvedDeployment {
	projectId: string;
	deploymentId: string;
	projectKind: "static" | "dynamic";
	organizationId: string;
	customDomainId?: string;
	environmentVariables?: Record<string, string>;
	databaseBindings?: DatabaseBinding[];
	queueBindings?: QueueBinding[];
	workflowBindings?: WorkflowBinding[];
	authBinding?: AuthBinding;
	ai?: boolean;
}

export interface CaddyVerifyResult {
	allowed: boolean;
	domain: string;
	message?: string;
}
