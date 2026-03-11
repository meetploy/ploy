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

const BUILDER_AGENT_STATE_BINDING = "PLOY_AGENT_STATE";
const BUILDER_AGENT_STATE_RESOURCE = "ploy_agent_state";
const BUILDER_AGENT_FILES_BINDING = "PLOY_AGENT_FILES";
const BUILDER_AGENT_FILES_RESOURCE = "ploy_agent_files";
const BUILDER_AGENT_WORKFLOW_BINDING = "PLOY_AGENT_WORKFLOW";
const BUILDER_AGENT_WORKFLOW_RESOURCE = "ploy_agent_run";
const BUILDER_AGENT_SCHEDULER_BINDING = "PLOY_AGENT_SCHEDULER";
const BUILDER_AGENT_SCHEDULER_RESOURCE = "ploy_agent_scheduler";

export function normalizePloyConfig(config: PloyConfig): PloyConfig;
export function normalizePloyConfig(
	config: PloyConfig | null | undefined,
): PloyConfig | null;
export function normalizePloyConfig(
	config: PloyConfig | null | undefined,
): PloyConfig | null {
	if (!config) {
		return null;
	}

	if (!config.agentSDK) {
		return config;
	}

	return {
		...config,
		ai: true,
		state: {
			[BUILDER_AGENT_STATE_BINDING]: BUILDER_AGENT_STATE_RESOURCE,
			...(config.state ?? {}),
		},
		fs: {
			[BUILDER_AGENT_FILES_BINDING]: BUILDER_AGENT_FILES_RESOURCE,
			...(config.fs ?? {}),
		},
		workflow: {
			[BUILDER_AGENT_WORKFLOW_BINDING]: BUILDER_AGENT_WORKFLOW_RESOURCE,
			...(config.workflow ?? {}),
		},
		timer: {
			[BUILDER_AGENT_SCHEDULER_BINDING]: BUILDER_AGENT_SCHEDULER_RESOURCE,
			...(config.timer ?? {}),
		},
	};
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
