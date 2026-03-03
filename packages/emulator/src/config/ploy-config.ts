import {
	type PloyConfig,
	type WorkflowBindingConfig,
	type WorkflowBindingValue,
	readPloyConfigSync,
	getWorkerEntryPoint as sharedGetWorkerEntryPoint,
	getWorkflowName,
	getWorkflowTimeout,
	getWorkflowStepTimeout,
	getWorkflowRetries,
	DEFAULT_WORKFLOW_TIMEOUT_S,
	DEFAULT_STEP_TIMEOUT_S,
	DEFAULT_RETRIES,
	hasBindings as sharedHasBindings,
} from "@meetploy/tools/cli";

export type { PloyConfig, WorkflowBindingConfig, WorkflowBindingValue };
export {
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
	const config = readPloyConfigSync(projectDir, configPath);

	if (!config.kind) {
		throw new Error(
			`Missing required field 'kind' in ${configPath ?? "ploy.yaml"}`,
		);
	}

	if (config.kind !== "dynamic" && config.kind !== "worker") {
		throw new Error(
			`Invalid kind '${config.kind}' in ${configPath ?? "ploy.yaml"}. Must be 'dynamic' or 'worker'`,
		);
	}

	return config;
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
