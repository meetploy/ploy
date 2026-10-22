import { posix } from "node:path";

import { parse as parseYaml } from "yaml";

import { logger } from "@meetploy/logger";
import {
	describeDeploySkipReason,
	getDeploySkipReason,
	type DeploySkipRules,
} from "@meetploy/shared";
import {
	parsePloyConfigContent,
	resolvePloyConfigExtends,
	type PloyDeployConfig,
	type WorkspaceConfig,
} from "@meetploy/tools";

import type { tables } from "@meetploy/db";
import type { SourceFileReader } from "@meetploy/source";

type Project = Pick<
	typeof tables.project.$inferSelect,
	| "id"
	| "ployConfigPath"
	| "baseDirectory"
	| "base"
	| "deployIgnoredBranches"
	| "deploySkipMarkers"
>;

export interface DeployPush {
	branch: string;
	commitSha: string;
	commitMessage: string | null;
	/**
	 * Config files missing at the pushed commit are read from this branch
	 * instead, so rules on the production branch also cover branches that
	 * carry no ploy.yaml (for example a branch holding only assets).
	 */
	defaultBranch?: string | null;
	reader: SourceFileReader;
}

const WORKSPACE_CONFIG_PATH = "ploy-workspace.yaml";

function rulesFromDeployConfig(
	deploy: PloyDeployConfig | undefined,
): DeploySkipRules | null {
	if (!deploy || typeof deploy !== "object") {
		return null;
	}
	return {
		ignoredBranches:
			typeof deploy.ignored_branches === "string"
				? deploy.ignored_branches
				: null,
		skipMarkers: Array.isArray(deploy.skip_markers)
			? deploy.skip_markers.filter(
					(marker): marker is string => typeof marker === "string",
				)
			: null,
	};
}

/**
 * The ploy.yaml paths a project's build reads, in precedence order; mirrors
 * the builder's resolution (`resolveBuildPloyConfig`).
 */
function ployConfigCandidates(project: Project): string[] {
	if (project.ployConfigPath) {
		return [project.ployConfigPath];
	}
	const workingDir = project.baseDirectory ?? project.base;
	const workingDirConfig = workingDir
		? posix.normalize(posix.join(workingDir, "ploy.yaml"))
		: null;
	return workingDirConfig && workingDirConfig !== "ploy.yaml"
		? [workingDirConfig, "ploy.yaml"]
		: ["ploy.yaml"];
}

export function createDeploySkipChecker(
	push: DeployPush,
): (project: Project) => Promise<string | null> {
	const files = new Map<string, Promise<string | null>>();
	const load = (path: string): Promise<string | null> => {
		let content = files.get(path);
		if (!content) {
			content = push.reader
				.readFile(path, push.commitSha)
				.catch(() => null)
				.then((atCommit) =>
					atCommit === null &&
					push.defaultBranch &&
					push.defaultBranch !== push.branch
						? push.reader.readFile(path, push.defaultBranch).catch(() => null)
						: atCommit,
				);
			files.set(path, content);
		}
		return content;
	};

	const workspaceRules = async (): Promise<DeploySkipRules | null> => {
		const content = await load(WORKSPACE_CONFIG_PATH);
		if (content === null) {
			return null;
		}
		try {
			const parsed: unknown = parseYaml(content);
			if (typeof parsed !== "object" || parsed === null) {
				return null;
			}
			return rulesFromDeployConfig((parsed as WorkspaceConfig).deploy);
		} catch (error) {
			logger.warn("Could not read deploy rules from ploy-workspace.yaml", {
				error: error instanceof Error ? error.message : String(error),
			});
			return null;
		}
	};
	let workspace: Promise<DeploySkipRules | null> | undefined;

	const projectRules = async (
		project: Project,
	): Promise<DeploySkipRules | null> => {
		for (const path of ployConfigCandidates(project)) {
			// eslint-disable-next-line no-await-in-loop
			const content = await load(path);
			if (content === null) {
				continue;
			}
			try {
				const parsed = parsePloyConfigContent(content, path);
				if (!parsed) {
					return null;
				}
				// eslint-disable-next-line no-await-in-loop
				const { config } = await resolvePloyConfigExtends(parsed, path, load);
				return rulesFromDeployConfig(config.deploy);
			} catch (error) {
				// The build reports config errors; never block a push on them.
				logger.warn("Could not read deploy rules from ploy.yaml", {
					projectId: project.id,
					path,
					error: error instanceof Error ? error.message : String(error),
				});
				return null;
			}
		}
		return null;
	};

	return async (project) => {
		const input = {
			branch: push.branch,
			commitMessage: push.commitMessage,
		};

		const settingsReason = getDeploySkipReason({
			...input,
			rules: [
				{
					ignoredBranches: project.deployIgnoredBranches,
					skipMarkers: project.deploySkipMarkers,
				},
			],
		});
		if (settingsReason) {
			return describeDeploySkipReason(settingsReason);
		}

		workspace ??= workspaceRules();
		const sources: Array<[string, DeploySkipRules | null]> = [
			[WORKSPACE_CONFIG_PATH, await workspace],
			["ploy.yaml", await projectRules(project)],
		];
		for (const [source, rules] of sources) {
			if (!rules) {
				continue;
			}
			const reason = getDeploySkipReason({ ...input, rules: [rules] });
			if (reason) {
				return `${describeDeploySkipReason(reason)} (${source})`;
			}
		}
		return null;
	};
}
