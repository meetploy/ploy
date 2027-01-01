import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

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
	findLocalConfigRoot,
	isPrivateStaticEntry,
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
		const config = validatePloyConfig(raw, configPath, {
			requireBuildForStatic: false,
		});
		// An extends chain can be resolved from the filesystem root outside Git.
		// That must not be the serving root for a local preview.
		const repo = findLocalConfigRoot(projectDir);
		const root = existsSync(join(repo, ".git")) ? repo : resolve(projectDir);
		const base = config.base
			? resolve(root, config.base)
			: loaded.absoluteAppDir;
		const path = relative(root, base);
		const parts = path ? path.split(sep) : [];
		if (
			isAbsolute(path) ||
			parts.some(
				(part) =>
					part === ".." ||
					part.toLowerCase() === ".ploy" ||
					isPrivateStaticEntry(part),
			)
		) {
			throw new Error(
				"Static base must be a public directory within the project or repository.",
			);
		}
		let appDir = realpathSync(root);
		for (const part of parts) {
			appDir = join(appDir, part);
			if (lstatSync(appDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
				throw new Error("Static base must not contain symbolic links.");
			}
		}
		return { appDir, config };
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
