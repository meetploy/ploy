import { ProjectKind } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	type PloyConfig,
	type PloyConfigKind,
	readAndValidatePloyConfig,
	getCompatibilityFlags,
	getCompatibilityDate,
	getWorkflowName,
	getWorkflowTimeout,
	getWorkflowStepTimeout,
	DEFAULT_COMPATIBILITY_FLAGS,
	DEFAULT_COMPATIBILITY_DATE,
	type WorkflowBindingValue,
} from "@meetploy/tools";

export type { PloyConfig, PloyConfigKind };
export {
	getCompatibilityFlags,
	getCompatibilityDate,
	getWorkflowName,
	getWorkflowTimeout,
	getWorkflowStepTimeout,
	DEFAULT_COMPATIBILITY_FLAGS,
	DEFAULT_COMPATIBILITY_DATE,
};

export function resolveAgentSDKBindings(config: PloyConfig): PloyConfig {
	if (!config.agentSDK) {
		return config;
	}

	const resolved = { ...config };

	resolved.ai = true;
	resolved.state = { PLOY_AGENT_STATE: "ploy_agent_state", ...config.state };
	resolved.fs = { PLOY_AGENT_FILES: "ploy_agent_files", ...config.fs };
	resolved.workflow = {
		PLOY_AGENT_WORKFLOW: "ploy_agent_run" as WorkflowBindingValue,
		...config.workflow,
	};
	resolved.timer = {
		PLOY_AGENT_SCHEDULER: "ploy_agent_scheduler",
		...config.timer,
	};

	return resolved;
}

export function normalizePloyConfig(config: PloyConfig): PloyConfig;
export function normalizePloyConfig(
	config: PloyConfig | null | undefined,
): PloyConfig | null;
export function normalizePloyConfig(
	config: PloyConfig | null | undefined,
): PloyConfig | null {
	return config ? resolveAgentSDKBindings(config) : null;
}

/**
 * Reads ploy.yaml from a local directory.
 * Use this for e2e tests or when the repository is already cloned.
 */
export async function readPloyConfigFromDirectory(
	projectDir: string,
): Promise<PloyConfig | null> {
	try {
		logger.info("Attempting to read ploy.yaml from directory", {
			path: projectDir,
		});

		const config = await readAndValidatePloyConfig(projectDir, undefined, {
			requireBuildForStatic: true,
		});

		if (config) {
			// Default to 'dynamic' if kind is not specified
			if (!config.kind) {
				config.kind = "dynamic";
				logger.info("ploy.yaml: defaulting to 'dynamic' kind");
			}

			const resolvedConfig = normalizePloyConfig(config);

			logger.info("Successfully read ploy.yaml from directory", {
				config: resolvedConfig,
			});

			if (resolvedConfig.db) {
				logger.info("ploy.yaml: validated database bindings", {
					bindings: Object.keys(resolvedConfig.db),
				});
			}
			if (resolvedConfig.queue) {
				logger.info("ploy.yaml: validated queue bindings", {
					bindings: Object.keys(resolvedConfig.queue),
				});
			}
			if (resolvedConfig.workflow) {
				logger.info("ploy.yaml: validated workflow bindings", {
					bindings: Object.keys(resolvedConfig.workflow),
				});
			}

			return resolvedConfig;
		} else {
			logger.info("No ploy.yaml found in directory", { projectDir });
		}

		return null;
	} catch (error) {
		logger.warn("Error reading ploy.yaml from directory", { error });
		throw error;
	}
}

export function mapKindToProjectKind(kind: PloyConfigKind): ProjectKind {
	return kind === "static" ? ProjectKind.STATIC : ProjectKind.DYNAMIC;
}
