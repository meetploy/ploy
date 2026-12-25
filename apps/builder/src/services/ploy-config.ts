import { join, relative } from "path";

import { logger } from "@meetploy/logger";
import { ProjectKind } from "@meetploy/shared/build-enums";
import {
	type PloyConfig,
	type PloyAssetsConfig,
	type PloyConfigKind,
	type LoadedPloyConfigFile,
	loadPloyConfigFile,
	validatePloyConfig,
	getCompatibilityFlags,
	getCompatibilityDate,
	getWorkflowName,
	getWorkflowTimeout,
	getWorkflowStepTimeout,
	getFileStorageName,
	getFileStorageMaxObjectSize,
	getServiceProject,
	getServiceBranch,
	inferCloudflareViteMain,
	getWranglerConfigFromPloy,
	ensureTemporaryWranglerConfig,
	resolveAgentSDKBindings,
	DEFAULT_COMPATIBILITY_FLAGS,
	DEFAULT_COMPATIBILITY_DATE,
} from "@meetploy/tools/build";

export type { PloyConfig, PloyAssetsConfig, PloyConfigKind };
export {
	getCompatibilityFlags,
	getCompatibilityDate,
	getFileStorageName,
	getFileStorageMaxObjectSize,
	getWorkflowName,
	getWorkflowTimeout,
	getWorkflowStepTimeout,
	getServiceProject,
	getServiceBranch,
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

function withoutBindings<T>(
	bindings: Record<string, T> | undefined,
	added: Record<string, T> | undefined,
): Record<string, T> | undefined {
	return (
		bindings &&
		Object.fromEntries(
			Object.entries(bindings).filter(
				([name, value]) => added?.[name] !== value,
			),
		)
	);
}

/**
 * Validates the config a build sandbox sends back. The build has already added
 * the `agentSDK` bindings, but the customer's code can change the result, so it
 * is not trusted: with `agentSDK: true`, exactly the names and values Ploy adds
 * are taken out, the rest is validated like a ploy.yaml, and Ploy adds its
 * bindings again. Every other reserved name is refused.
 */
export function validateBuiltPloyConfig(config: PloyConfig): PloyConfig {
	if (config.agentSDK !== true) {
		return validatePloyConfig(config);
	}
	const added = resolveAgentSDKBindings({ agentSDK: true });
	return resolveAgentSDKBindings(
		validatePloyConfig({
			...config,
			state: withoutBindings(config.state, added.state),
			fs: withoutBindings(config.fs, added.fs),
			workflow: withoutBindings(config.workflow, added.workflow),
			timer: withoutBindings(config.timer, added.timer),
		}),
	);
}

/**
 * Reads a ploy.yaml at `configPath` (relative to `rootDir`), resolving its
 * `extends` chain within `rootDir`, then validates and normalizes the merged
 * config for a deployment build.
 */
export async function readBuildPloyConfig(
	rootDir: string,
	configPath: string,
): Promise<LoadedPloyConfigFile | null> {
	try {
		logger.info("Attempting to read ploy.yaml", { rootDir, configPath });

		const loaded = await loadPloyConfigFile(rootDir, configPath);
		if (!loaded) {
			logger.info("No ploy.yaml found", { rootDir, configPath });
			return null;
		}

		const config = validatePloyConfig(loaded.config, loaded.configPath, {
			requireBuildForStatic: true,
		});

		// Default to 'dynamic' if kind is not specified
		if (!config.kind) {
			config.kind = "dynamic";
			logger.info("ploy.yaml: defaulting to 'dynamic' kind");
		}

		const resolvedConfig = normalizePloyConfig(config);

		logger.info("Successfully read ploy.yaml", {
			configPath: loaded.configPath,
			chain: loaded.chain,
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

		return { ...loaded, config: resolvedConfig };
	} catch (error) {
		logger.warn("Error reading ploy.yaml", { error });
		throw error;
	}
}

/**
 * Reads ploy.yaml from a local directory.
 * Use this for e2e tests or when the repository is already cloned.
 */
export async function readPloyConfigFromDirectory(
	projectDir: string,
): Promise<PloyConfig | null> {
	const loaded = await readBuildPloyConfig(projectDir, "ploy.yaml");
	return loaded?.config ?? null;
}

export interface BuildPloyConfigResolution {
	ployConfig: PloyConfig | null;
	/** Absolute directory of the ploy.yaml that was read. */
	ployConfigDir: string;
	/** Absolute directory the app is built from. */
	workingDir: string;
	/**
	 * Absolute paths of the configs that were merged, leaf first; more than
	 * one entry means the config uses `extends`. Empty without a config.
	 */
	chain: string[];
	/** Human-readable summary for the deployment's build log. */
	logMessage: string;
}

function absoluteChain(
	repoDir: string,
	loaded: LoadedPloyConfigFile,
): string[] {
	return loaded.chain.map((path) => join(repoDir, path));
}

function describeLoadedConfig(loaded: LoadedPloyConfigFile): string {
	const parents = loaded.chain.slice(1);
	const extendsInfo =
		parents.length > 0 ? `extends ${parents.join(" -> ")}; ` : "";
	return `Read ploy.yaml from ${loaded.configPath} (${extendsInfo}app directory: ${loaded.appDir})\n${JSON.stringify(loaded.config)}`;
}

/**
 * Picks the ploy.yaml a deployment builds from.
 *
 * Projects with a `ployConfigPath` read exactly that file (relative to the
 * repository root); a missing file fails the deployment rather than silently
 * falling back to another config. They build from the config's app directory
 * when the config sets `base` or `extends`, else from `workingDir` (the
 * project's base directory setting) when one is configured. Legacy projects
 * read the root ploy.yaml, overridden by one in `workingDir`.
 */
export async function resolveBuildPloyConfig(
	repoDir: string,
	workingDir: string,
	ployConfigPath?: string,
): Promise<BuildPloyConfigResolution> {
	if (ployConfigPath) {
		const loaded = await readBuildPloyConfig(repoDir, ployConfigPath);
		if (!loaded) {
			throw new Error(
				`ploy.yaml not found at ${ployConfigPath}. This project deploys from that file; restore it or reconnect the project to an existing ploy.yaml.`,
			);
		}
		const configSetsAppDir =
			loaded.chain.length > 1 || loaded.config.base !== undefined;
		return {
			ployConfig: loaded.config,
			ployConfigDir: loaded.absoluteConfigDir,
			workingDir:
				configSetsAppDir || workingDir === repoDir
					? loaded.absoluteAppDir
					: workingDir,
			chain: absoluteChain(repoDir, loaded),
			logMessage: describeLoadedConfig(loaded),
		};
	}

	let loaded = await readBuildPloyConfig(repoDir, "ploy.yaml");

	// A ploy.yaml in the working directory takes precedence over the root one
	if (workingDir !== repoDir) {
		const workingDirConfig = await readBuildPloyConfig(
			repoDir,
			join(relative(repoDir, workingDir), "ploy.yaml"),
		);
		if (workingDirConfig) {
			logger.info(
				"Using ploy.yaml from working directory (takes precedence over root)",
				{ workingDir },
			);
			loaded = workingDirConfig;
		}
	}

	if (!loaded) {
		const relWorkingDir = relative(repoDir, workingDir) || ".";
		const searchedPaths =
			workingDir !== repoDir
				? `./ploy.yaml and ${join(relWorkingDir, "ploy.yaml")}`
				: "./ploy.yaml";
		return {
			ployConfig: null,
			ployConfigDir: repoDir,
			workingDir,
			chain: [],
			logMessage: `No ploy.yaml found (searched: ${searchedPaths})`,
		};
	}

	return {
		ployConfig: loaded.config,
		ployConfigDir: loaded.absoluteConfigDir,
		workingDir: loaded.chain.length > 1 ? loaded.absoluteAppDir : workingDir,
		chain: absoluteChain(repoDir, loaded),
		logMessage: describeLoadedConfig(loaded),
	};
}

export function mapKindToProjectKind(kind: PloyConfigKind): ProjectKind {
	return kind === "static" ? ProjectKind.STATIC : ProjectKind.DYNAMIC;
}
