import {
	type FileStorageBindingValue,
	type PloyConfig,
	type WorkflowBindingConfig,
	type WorkflowBindingValue,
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
	validatePloyConfig,
	localConfigFile,
	readLocalPloyConfigFileSync,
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

export function readEmulatorProject(projectDir: string, configPath?: string) {
	const loaded = readLocalPloyConfigFileSync(projectDir, configPath);
	if (!loaded) {
		throw new Error(
			`Config file not found or empty: ${localConfigFile(projectDir, configPath)}`,
		);
	}
	const raw = loaded.config;
	if (raw.kind === "static") {
		return {
			appDir: loaded.absoluteAppDir,
			config: validatePloyConfig(raw, configPath, {
				requireBuildForStatic: false,
			}),
		};
	}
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
			`Invalid kind '${raw.kind}' in ${configPath ?? "ploy.yaml"}. Must be 'nextjs', 'static', 'dynamic', or 'worker'`,
		);
	}
	return { appDir: projectDir, config: resolveAgentSDKBindings(raw) };
}

export function readPloyConfig(
	projectDir: string,
	configPath?: string,
): PloyConfig {
	return readEmulatorProject(projectDir, configPath).config;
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
