import { readdirSync, existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";

import { parse as parseYaml } from "yaml";

import { findLocalConfigRoot, loadPloyConfigFile } from "./ploy-config-file.js";
import {
	validateDeployConfig,
	validatePloyConfig,
	type PloyConfig,
	type PloyDeployConfig,
} from "./ploy-config.js";

export const PROJECT_CONFIG_FILE = "ploy.yaml";
export const WORKSPACE_CONFIG_FILE = "ploy-workspace.yaml";

/**
 * Framework build outputs that copy the project tree — `ploy.yaml` included —
 * into themselves. OpenNext, for example, writes
 * `.open-next/server-functions/default/<project>/ploy.yaml`, so a project that
 * has been built once would otherwise be discovered twice and fail as a
 * duplicate name.
 */
const BUILD_OUTPUT_DIRS = [
	".open-next",
	".output",
	".vercel",
	".vinxi",
	".wrangler",
	".svelte-kit",
	".nuxt",
	".source",
	".next-dev",
];

// Bare directory names match at any depth (see compileGlob), so a build output
// nested under a workspace package is excluded too.
export const DEFAULT_EXCLUDES = ["node_modules/**", ...BUILD_OUTPUT_DIRS];

const PROJECT_NAME_REGEX = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Validates that a string is a safe, repo-relative POSIX path ending in
 * `ploy.yaml`. Rejects absolute paths, `..` segments, backslashes, and
 * leading/trailing slashes. Used everywhere `ployConfigPath` crosses a
 * trust boundary (API request bodies, persisted DB rows).
 */
export function isSafePloyConfigPath(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0) {
		return false;
	}
	if (value.includes("\\")) {
		return false;
	}
	if (value.startsWith("/") || value.endsWith("/")) {
		return false;
	}
	if (
		value !== PROJECT_CONFIG_FILE &&
		!value.endsWith(`/${PROJECT_CONFIG_FILE}`)
	) {
		return false;
	}
	for (const segment of value.split("/")) {
		if (segment === "" || segment === "." || segment === "..") {
			return false;
		}
	}
	return true;
}

const ALWAYS_SKIP_DIRS = new Set([
	"node_modules",
	".git",
	".next",
	".turbo",
	"dist",
	".ploy",
	...BUILD_OUTPUT_DIRS,
]);

export interface WorkspaceConfig {
	exclude?: string[];
	env?: Record<string, string>;
	ports?: {
		worker?: { from?: number };
		http?: { from?: number };
	};
	dashboard?: { port?: number };
	// Deploy rules that apply to every project in the repository, in addition
	// to each project's own `deploy` section.
	deploy?: PloyDeployConfig;
}

export interface DiscoveredProject {
	/** Resolved name: explicit `name` field, else parent directory basename. */
	name: string;
	/** Absolute path to the project directory (the dir containing ploy.yaml). */
	dir: string;
	/** Absolute path to the project's ploy.yaml. */
	configPath: string;
	/** POSIX path of the project dir relative to the workspace root. */
	relativeDir: string;
	/** Validated ploy.yaml content, with `extends` resolved. */
	config: PloyConfig;
	/** Absolute path of the ploy.yaml this one extends, if any. */
	extends?: string;
	/**
	 * Absolute directory the app is built from: `dir`, unless the config
	 * extends another one or sets `base` (see `ResolvedPloyConfig.appDir`).
	 */
	appDir: string;
}

export interface DiscoverProjectsOptions {
	/** Exclude globs (POSIX, relative to repoRoot). Merged with defaults. */
	exclude?: string[];
	/**
	 * Pre-supplied list of POSIX paths relative to repoRoot.
	 * If omitted, the scanner uses `git ls-files`, falling back to a
	 * recursive walk that skips common build directories.
	 */
	files?: string[];
}

export type PloyRootKind = "workspace" | "project" | "none";

export interface PloyRoot {
	kind: PloyRootKind;
	root: string;
}

/**
 * Compiles a POSIX glob pattern into a RegExp matched against POSIX-style paths.
 * Supports:
 *   - `*`: matches anything except `/`
 *   - `**`: matches across directory boundaries
 *   - `?`: matches a single non-slash character
 *
 * Patterns ending in `/` or that don't contain `/` match recursively as
 * directory excludes (e.g., `node_modules` excludes everything inside it).
 */
function compileGlob(pattern: string): RegExp {
	let normalized = pattern.replace(/\\/g, "/").replace(/\/+$/, "");
	if (!normalized.includes("/") && !normalized.includes("*")) {
		normalized = `**/${normalized}/**`;
	}

	let regex = "";
	for (let i = 0; i < normalized.length; i++) {
		const ch = normalized[i];
		if (ch === "*") {
			if (normalized[i + 1] === "*") {
				if (normalized[i + 2] === "/") {
					regex += "(?:.*/)?";
					i += 2;
				} else {
					regex += ".*";
					i += 1;
				}
			} else {
				regex += "[^/]*";
			}
		} else if (ch === "?") {
			regex += "[^/]";
		} else if (ch === ".") {
			regex += "\\.";
		} else if ("+^$()|{}[]\\".includes(ch)) {
			regex += `\\${ch}`;
		} else {
			regex += ch;
		}
	}

	return new RegExp(`^${regex}$`);
}

function matchesAnyGlob(path: string, patterns: RegExp[]): boolean {
	return patterns.some((re) => re.test(path));
}

function toPosix(path: string): string {
	return sep === "/" ? path : path.split(sep).join("/");
}

function listFilesViaWalk(repoRoot: string): string[] {
	const out: string[] = [];
	const stack: string[] = [repoRoot];
	while (stack.length > 0) {
		const dir = stack.pop()!;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.isDirectory()) {
				if (ALWAYS_SKIP_DIRS.has(entry.name)) {
					continue;
				}
				stack.push(join(dir, entry.name));
			} else if (entry.isFile() && entry.name === PROJECT_CONFIG_FILE) {
				out.push(toPosix(relative(repoRoot, join(dir, entry.name))));
			}
		}
	}
	return out;
}

/**
 * Filters a flat list of repo-relative POSIX paths down to `ploy.yaml`
 * files that aren't excluded. Pure function — does not touch the
 * filesystem. Useful for the cloud scanner which feeds in a list from
 * the GitHub tree API.
 */
export function filterPloyYamlPaths(
	files: string[],
	excludes: string[] = [],
): string[] {
	const compiled = [...DEFAULT_EXCLUDES, ...excludes].map(compileGlob);
	return files
		.filter(
			(file) =>
				(file === PROJECT_CONFIG_FILE ||
					file.endsWith(`/${PROJECT_CONFIG_FILE}`)) &&
				!matchesAnyGlob(file, compiled),
		)
		.sort((a, b) => a.localeCompare(b));
}

/**
 * Finds all `ploy.yaml` files under `repoRoot`, applying default and
 * user-supplied excludes. Each result is validated and returned with its
 * resolved name. Throws on duplicate names.
 */
export async function discoverProjects(
	repoRoot: string,
	opts: DiscoverProjectsOptions = {},
): Promise<DiscoveredProject[]> {
	// Local discovery walks the working tree so freshly-added (untracked)
	// `ploy.yaml` files are picked up immediately. Cloud discovery passes
	// `opts.files` from the GitHub tree API and skips the walk.
	const sourceFiles = opts.files ?? listFilesViaWalk(repoRoot);
	const candidates = filterPloyYamlPaths(sourceFiles, opts.exclude ?? []);

	// `extends` and `base` resolve against the enclosing repository, which can
	// sit above a workspace rooted in a subdirectory.
	const configRoot = findLocalConfigRoot(repoRoot);
	const projects: DiscoveredProject[] = [];
	for (const relConfigPath of candidates) {
		const projectDir = join(repoRoot, dirname(relConfigPath));
		const loaded = await loadPloyConfigFile(
			configRoot,
			relative(configRoot, join(repoRoot, relConfigPath)),
		);
		if (!loaded) {
			continue;
		}
		const config = validatePloyConfig(loaded.config, relConfigPath);
		const name = resolveProjectName(config, projectDir);
		projects.push({
			name,
			dir: projectDir,
			configPath: join(repoRoot, relConfigPath),
			relativeDir: toPosix(relative(repoRoot, projectDir)),
			config,
			...(loaded.chain.length > 1
				? { extends: join(configRoot, loaded.chain[1]) }
				: {}),
			appDir: loaded.absoluteAppDir,
		});
	}

	validateWorkspaceProjectNames(projects);

	projects.sort((a, b) => a.relativeDir.localeCompare(b.relativeDir));
	return projects;
}

/**
 * Returns the resolved project name for a `ploy.yaml`: explicit `name:`
 * field if present and valid, otherwise the basename of the project's
 * directory. Throws when an explicit name doesn't match the project-name
 * regex.
 */
export function resolveProjectName(
	config: PloyConfig,
	projectDirOrPath: string,
): string {
	const explicit = config.name?.trim();
	if (explicit) {
		if (!PROJECT_NAME_REGEX.test(explicit)) {
			throw new Error(
				`Invalid project name '${explicit}' in ${join(projectDirOrPath, PROJECT_CONFIG_FILE)}. ` +
					`Project names must match ${PROJECT_NAME_REGEX.source} (lowercase letters, digits, hyphens).`,
			);
		}
		return explicit;
	}
	return basename(projectDirOrPath);
}

/**
 * Throws when two projects in the workspace resolve to the same name.
 * Names are case-sensitive.
 */
export function validateWorkspaceProjectNames(
	projects: DiscoveredProject[],
): void {
	const byName = new Map<string, DiscoveredProject>();
	for (const project of projects) {
		const existing = byName.get(project.name);
		if (existing) {
			throw new Error(
				`Duplicate project name '${project.name}' in workspace. ` +
					`Both '${existing.relativeDir}' and '${project.relativeDir}' resolve to the same name. ` +
					`Add an explicit 'name:' field to one of their ploy.yaml files.`,
			);
		}
		byName.set(project.name, project);
	}
}

async function readWorkspaceConfig(
	repoRoot: string,
): Promise<WorkspaceConfig | null> {
	const path = join(repoRoot, WORKSPACE_CONFIG_FILE);
	if (!existsSync(path)) {
		return null;
	}
	const content = await readFile(path, "utf-8");
	const parsed = (parseYaml(content) ?? {}) as WorkspaceConfig;
	validateWorkspaceConfig(parsed, path);
	return parsed;
}

/**
 * Validates the shape of a parsed `ploy-workspace.yaml`. Throws on
 * malformed input. Used by both the local scanner and the cloud scan
 * service.
 */
export function validateWorkspaceConfig(config: unknown, path: string): void {
	if (typeof config !== "object" || config === null || Array.isArray(config)) {
		throw new Error(`${path} must be a YAML mapping`);
	}
	const workspace = config as Record<string, unknown>;
	if (workspace.exclude !== undefined) {
		if (!Array.isArray(workspace.exclude)) {
			throw new Error(`'exclude' in ${path} must be an array of strings`);
		}
		for (const pattern of workspace.exclude) {
			if (typeof pattern !== "string") {
				throw new Error(`'exclude' in ${path} must contain only strings`);
			}
		}
	}
	if (workspace.env !== undefined) {
		if (typeof workspace.env !== "object" || workspace.env === null) {
			throw new Error(`'env' in ${path} must be a map of KEY: value`);
		}
	}
	validateDeployConfig(workspace.deploy as PloyDeployConfig | undefined, path);
	if (workspace.dashboard !== undefined) {
		const dashboard = workspace.dashboard as Record<string, unknown>;
		validatePortNumber(dashboard.port, "dashboard.port", path);
	}
	if (workspace.ports !== undefined) {
		if (
			typeof workspace.ports !== "object" ||
			workspace.ports === null ||
			Array.isArray(workspace.ports)
		) {
			throw new Error(`'ports' in ${path} must be an object`);
		}
		const ports = workspace.ports as Record<string, unknown>;
		for (const [key, value] of Object.entries(ports)) {
			if (typeof value !== "object" || value === null || Array.isArray(value)) {
				throw new Error(`'ports.${key}' in ${path} must be an object`);
			}
			const entry = value as Record<string, unknown>;
			validatePortNumber(entry.from, `ports.${key}.from`, path);
		}
	}
}

function validatePortNumber(value: unknown, field: string, path: string): void {
	if (value === undefined) {
		return;
	}
	if (
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		value < 1 ||
		value > 65535
	) {
		throw new Error(
			`'${field}' in ${path} must be an integer between 1 and 65535`,
		);
	}
}

/**
 * Loads optional `ploy-workspace.yaml` and the discovered project list.
 * If the workspace file is missing, default excludes still apply.
 */
export async function loadWorkspaceConfig(repoRoot: string): Promise<{
	workspace: WorkspaceConfig | null;
	projects: DiscoveredProject[];
}> {
	const workspace = await readWorkspaceConfig(repoRoot);
	const projects = await discoverProjects(repoRoot, {
		exclude: workspace?.exclude,
	});
	return { workspace, projects };
}

/**
 * Walks up from `cwd` to determine whether the caller is inside a single
 * project, a workspace, or neither.
 *
 * Resolution order at each ancestor (closer wins):
 *   1. `ploy.yaml` → `{ kind: "project", root: <ancestor> }`.
 *   2. `ploy-workspace.yaml` → `{ kind: "workspace", root: <ancestor> }`.
 *
 * If neither is found anywhere above `cwd`, `cwd` is scanned for `ploy.yaml`
 * files. Multiple matches → workspace; exactly one → project at its dir;
 * none → `kind: "none"`.
 */
export function findPloyRoot(cwd: string): PloyRoot {
	let current = cwd;
	while (true) {
		if (existsSync(join(current, WORKSPACE_CONFIG_FILE))) {
			return { kind: "workspace", root: current };
		}
		if (existsSync(join(current, PROJECT_CONFIG_FILE))) {
			// A `ploy.yaml` here makes this the closest project. If there are
			// nested `ploy.yaml`s under `current`, treat it as a workspace
			// rooted at the same dir (the root config is one of the projects).
			const nested = listFilesViaWalk(current);
			if (nested.length > 1) {
				return { kind: "workspace", root: current };
			}
			return { kind: "project", root: current };
		}
		const parent = dirname(current);
		if (parent === current) {
			break;
		}
		current = parent;
	}

	if (!isDirectory(cwd)) {
		return { kind: "none", root: cwd };
	}

	const found = listFilesViaWalk(cwd);
	if (found.length === 0) {
		return { kind: "none", root: cwd };
	}
	if (found.length === 1) {
		return { kind: "project", root: join(cwd, dirname(found[0])) };
	}
	return { kind: "workspace", root: cwd };
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}
