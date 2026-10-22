import { parse as parseYaml } from "yaml";

import { logger } from "@meetploy/logger";
import {
	filterPloyYamlPaths,
	parsePloyConfigContent,
	resolvePloyConfigExtends,
	resolveProjectName,
	validatePloyConfig,
	validateWorkspaceConfig,
	type PloyConfig,
	type WorkspaceConfig,
} from "@meetploy/tools";

import type { SourceFileReader } from "@meetploy/source";

const PLOY_WORKSPACE_FILE = "ploy-workspace.yaml";
const PLOY_PROJECT_FILE = "ploy.yaml";

export interface ScannedProject {
	/** POSIX path of ploy.yaml relative to repo root. */
	configPath: string;
	/** POSIX directory containing the ploy.yaml. */
	dir: string;
	/** Resolved name (explicit `name:` field, else parent directory name). */
	name: string;
	/** The parsed and validated ploy.yaml content, with `extends` resolved. */
	config: PloyConfig;
	/** Repo-relative path of the ploy.yaml this one extends, if any. */
	extends?: string;
}

export interface ScannedRepository {
	/** Path of ploy-workspace.yaml relative to repo root, or null. */
	workspacePath: string | null;
	/** The parsed workspace config (if a ploy-workspace.yaml exists). */
	workspace: WorkspaceConfig | null;
	/** Detected projects, sorted by config path. */
	projects: ScannedProject[];
	/** ploy.yaml paths that were found but failed to parse/validate. */
	invalid: Array<{ path: string; reason: string }>;
}

/**
 * Scans a repository for ploy.yaml files through the source provider's file
 * reader (no clone required) and returns the detected workspace + project
 * list. `repo` is the repository name, used to name a root-level project.
 */
export async function scanRepositoryForPloyProjects(
	reader: SourceFileReader,
	repo: string,
	ref: string,
): Promise<ScannedRepository> {
	const files = await reader.listFiles(ref);

	let workspacePath: string | null = null;
	let workspace: WorkspaceConfig | null = null;
	if (files.includes(PLOY_WORKSPACE_FILE)) {
		const content = await reader.readFile(PLOY_WORKSPACE_FILE, ref);
		if (content !== null) {
			try {
				const parsed = (parseYaml(content) ?? {}) as WorkspaceConfig;
				validateWorkspaceConfig(parsed, PLOY_WORKSPACE_FILE);
				workspace = parsed;
				workspacePath = PLOY_WORKSPACE_FILE;
			} catch (err) {
				logger.warn("Invalid ploy-workspace.yaml; ignoring excludes", {
					repo,
					ref,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}

	const candidates = filterPloyYamlPaths(files, workspace?.exclude ?? []);

	// Configs are fetched at most once, even when several variants extend
	// the same parent.
	const fileSet = new Set(files);
	const contentCache = new Map<string, Promise<string | null>>();
	const loadFile = (path: string): Promise<string | null> => {
		if (!fileSet.has(path)) {
			return Promise.resolve(null);
		}
		let content = contentCache.get(path);
		if (!content) {
			content = reader.readFile(path, ref);
			contentCache.set(path, content);
		}
		return content;
	};

	const projects: ScannedProject[] = [];
	const invalid: Array<{ path: string; reason: string }> = [];

	for (const configPath of candidates) {
		// eslint-disable-next-line no-await-in-loop
		const content = await loadFile(configPath);
		if (content === null) {
			invalid.push({ path: configPath, reason: "Failed to fetch content" });
			continue;
		}

		let config: PloyConfig;
		let parentPath: string | undefined;
		try {
			const parsed = parsePloyConfigContent(content, configPath);
			if (!parsed) {
				throw new Error(`${configPath} is empty`);
			}
			// eslint-disable-next-line no-await-in-loop
			const resolved = await resolvePloyConfigExtends(
				parsed,
				configPath,
				loadFile,
			);
			config = validatePloyConfig(resolved.config, configPath);
			parentPath = resolved.chain.at(1);
		} catch (err) {
			invalid.push({
				path: configPath,
				reason: err instanceof Error ? err.message : String(err),
			});
			continue;
		}

		const dir =
			configPath === PLOY_PROJECT_FILE
				? "."
				: configPath.slice(0, configPath.length - PLOY_PROJECT_FILE.length - 1);

		try {
			const name = resolveProjectName(config, dir === "." ? repo : dir);
			projects.push({
				configPath,
				dir,
				name,
				config,
				...(parentPath ? { extends: parentPath } : {}),
			});
		} catch (err) {
			invalid.push({
				path: configPath,
				reason: err instanceof Error ? err.message : String(err),
			});
		}
	}

	const seenNames = new Map<string, ScannedProject>();
	const dedupedProjects: ScannedProject[] = [];
	for (const project of projects) {
		const existing = seenNames.get(project.name);
		if (existing) {
			invalid.push({
				path: project.configPath,
				reason: `Duplicate project name '${project.name}' (also at ${existing.configPath})`,
			});
			continue;
		}
		seenNames.set(project.name, project);
		dedupedProjects.push(project);
	}

	return {
		workspacePath,
		workspace,
		projects: dedupedProjects,
		invalid,
	};
}
