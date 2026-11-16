import {
	type FileStorageBindingValue,
	type PloyConfig,
	type WorkflowBindingConfig,
	type WorkflowBindingValue,
	readPloyConfigSync,
	getWorkerEntryPoint as sharedGetWorkerEntryPoint,
	getFileStorageMaxObjectSize,
	getFileStorageName,
	getWorkflowName,
	getWorkflowTimeout,
	getWorkflowStepTimeout,
	getWorkflowRetries,
	DEFAULT_WORKFLOW_TIMEOUT_S,
	DEFAULT_STEP_TIMEOUT_S,
	DEFAULT_RETRIES,
	hasBindings as sharedHasBindings,
	resolveAgentSDKBindings,
} from "@meetploy/tools/cli";

export type {
	FileStorageBindingValue,
	PloyConfig,
	WorkflowBindingConfig,
	WorkflowBindingValue,
};
export {
	getFileStorageMaxObjectSize,
	getFileStorageName,
	getWorkflowName,
	getWorkflowTimeout,
	getWorkflowStepTimeout,
	getWorkflowRetries,
	DEFAULT_WORKFLOW_TIMEOUT_S,
	DEFAULT_STEP_TIMEOUT_S,
	DEFAULT_RETRIES,
};

export function readPloyConfig(
	projectDir: string,
	configPath?: string,
): PloyConfig {
	const raw = readPloyConfigSync(projectDir, configPath);

	if (!raw.kind) {
		throw new Error(
			`Missing required field 'kind' in ${configPath ?? "ploy.yaml"}`,
		);
	}

	if (
		raw.kind !== "nextjs" &&
		raw.kind !== "dynamic" &&
		raw.kind !== "worker"
	) {
		throw new Error(
			`Invalid kind '${raw.kind}' in ${configPath ?? "ploy.yaml"}. Must be 'nextjs', 'dynamic', or 'worker'`,
		);
	}

	// Expand agentSDK: true into concrete bindings
	return resolveAgentSDKBindings(raw);
}

export function getWorkerEntryPoint(
	projectDir: string,
	config: PloyConfig,
): string {
	return sharedGetWorkerEntryPoint(projectDir, config);
}

export function hasBindings(config: PloyConfig): boolean {
	return sharedHasBindings(config);
}
