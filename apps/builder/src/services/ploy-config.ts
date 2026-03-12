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

export const BUILDER_AGENT_SDK_BINDINGS = {
	state: {
		binding: "PLOY_AGENT_STATE",
		resource: "ploy_agent_state",
	},
	fs: {
		binding: "PLOY_AGENT_FILES",
		resource: "ploy_agent_files",
	},
	workflow: {
		binding: "PLOY_AGENT_WORKFLOW",
		resource: "ploy_agent_run",
	},
	timer: {
		binding: "PLOY_AGENT_SCHEDULER",
		resource: "ploy_agent_scheduler",
	},
} as const;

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
			[BUILDER_AGENT_SDK_BINDINGS.state.binding]:
				BUILDER_AGENT_SDK_BINDINGS.state.resource,
			...(config.state ?? {}),
		},
		fs: {
			[BUILDER_AGENT_SDK_BINDINGS.fs.binding]:
				BUILDER_AGENT_SDK_BINDINGS.fs.resource,
			...(config.fs ?? {}),
		},
		workflow: {
			[BUILDER_AGENT_SDK_BINDINGS.workflow.binding]:
				BUILDER_AGENT_SDK_BINDINGS.workflow.resource,
			...(config.workflow ?? {}),
		},
		timer: {
			[BUILDER_AGENT_SDK_BINDINGS.timer.binding]:
				BUILDER_AGENT_SDK_BINDINGS.timer.resource,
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
