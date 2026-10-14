import { posix } from "node:path";

import { logger } from "@meetploy/logger";
import {
	describeDeploySkipReason,
	getDeploySkipReason,
	type DeploySkipRules,
} from "@meetploy/shared";
import {
	parsePloyConfigContent,
	resolvePloyConfigExtends,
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
	reader: SourceFileReader;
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

/**
 * Returns a checker that tells, per project, why a push should not be
 * deployed (or null to deploy it). Rules come from the built-in commit
 * markers, the project's settings and the `deploy` section of the project's
 * ploy.yaml at the pushed commit. Files are read once per push.
 */
export function createDeploySkipChecker(
	push: DeployPush,
): (project: Project) => Promise<string | null> {
	const files = new Map<string, Promise<string | null>>();
	const load = (path: string): Promise<string | null> => {
		let content = files.get(path);
		if (!content) {
			content = push.reader.readFile(path, push.commitSha).catch(() => null);
			files.set(path, content);
		}
		return content;
	};

	const loadConfigRules = async (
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
				return {
					ignoredBranches: config.deploy?.ignored_branches,
					skipMarkers: Array.isArray(config.deploy?.skip_markers)
						? config.deploy.skip_markers.filter(
								(marker): marker is string => typeof marker === "string",
							)
						: null,
				};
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
		const rules: DeploySkipRules[] = [
			{
				ignoredBranches: project.deployIgnoredBranches,
				skipMarkers: project.deploySkipMarkers,
			},
		];
		const input = {
			branch: push.branch,
			commitMessage: push.commitMessage,
		};

		const settingsReason = getDeploySkipReason({ ...input, rules });
		if (settingsReason) {
			return describeDeploySkipReason(settingsReason);
		}

		const configRules = await loadConfigRules(project);
		if (!configRules) {
			return null;
		}
		const configReason = getDeploySkipReason({
			...input,
			rules: [configRules],
		});
		return configReason
			? `${describeDeploySkipReason(configReason)} (ploy.yaml)`
			: null;
	};
}
