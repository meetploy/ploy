import { ProjectKind } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	type PloyConfig,
	type PloyAssetsConfig,
	type PloyConfigKind,
	type QueueBindingConfig,
	type QueueBindingValue,
	readAndValidatePloyConfig,
	getCompatibilityFlags,
	getCompatibilityDate,
	getQueueBatchMaxItems,
	getQueueBatchMaxWaitMs,
	getQueueName,
	getWorkflowName,
	getWorkflowTimeout,
	getWorkflowStepTimeout,
	inferCloudflareViteMain,
	getWranglerConfigFromPloy,
	ensureTemporaryWranglerConfig,
	resolveAgentSDKBindings,
	DEFAULT_COMPATIBILITY_FLAGS,
	DEFAULT_COMPATIBILITY_DATE,
} from "@meetploy/tools";

export type {
	PloyConfig,
	PloyAssetsConfig,
	PloyConfigKind,
	QueueBindingConfig,
	QueueBindingValue,
};
export {
	getCompatibilityFlags,
	getCompatibilityDate,
	getQueueBatchMaxItems,
	getQueueBatchMaxWaitMs,
	getQueueName,
	getWorkflowName,
	getWorkflowTimeout,
	getWorkflowStepTimeout,
	inferCloudflareViteMain,
	getWranglerConfigFromPloy,
	ensureTemporaryWranglerConfig,
	resolveAgentSDKBindings,
	DEFAULT_COMPATIBILITY_FLAGS,
	DEFAULT_COMPATIBILITY_DATE,
};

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
