import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
	dirname,
	isAbsolute,
	join,
	parse,
	relative,
	resolve,
	sep,
} from "node:path";

import {
	parsePloyConfigContent,
	resolvePloyConfigExtends,
	resolvePloyConfigExtendsSync,
	type ResolvedPloyConfig,
} from "./ploy-config-extends.js";

/*
 * Reading ploy.yaml from disk, for every tool that runs next to a project.
 *
 * The Next.js package cannot depend on this package at runtime, so its build
 * copies this file and ploy-config-extends.ts to packages/nextjs/src. Import
 * nothing here that it does not have.
 */

export interface LoadedPloyConfigFile extends ResolvedPloyConfig {
	/** Root-relative POSIX path of the loaded ploy.yaml. */
	configPath: string;
	/** Absolute directory containing the loaded ploy.yaml. */
	absoluteConfigDir: string;
	/** Absolute app directory (see {@link ResolvedPloyConfig.appDir}). */
	absoluteAppDir: string;
}

function toRootRelative(rootDir: string, path: string): string {
	const rel = relative(rootDir, resolve(rootDir, path));
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		throw new Error(`${path} is outside ${rootDir}`);
	}
	return sep === "/" ? rel : rel.split(sep).join("/");
}

function readFileIfExistsSync(path: string): string | null {
	try {
		return readFileSync(path, "utf-8");
	} catch (error) {
		if (isNotFoundError(error)) {
			return null;
		}
		throw error;
	}
}

async function readFileIfExists(path: string): Promise<string | null> {
	try {
		return await readFile(path, "utf-8");
	} catch (error) {
		if (isNotFoundError(error)) {
			return null;
		}
		throw error;
	}
}

function isNotFoundError(error: unknown): boolean {
	return (
		!!error &&
		typeof error === "object" &&
		"code" in error &&
		(error.code === "ENOENT" || error.code === "ENOTDIR")
	);
}

function toLoadedFile(
	rootDir: string,
	configPath: string,
	resolved: ResolvedPloyConfig,
): LoadedPloyConfigFile {
	return {
		...resolved,
		configPath,
		absoluteConfigDir: dirname(join(rootDir, configPath)),
		absoluteAppDir: join(rootDir, resolved.appDir),
	};
}

/**
 * Reads a ploy.yaml and resolves its `extends` chain. `configPath` is
 * relative to `rootDir`, which `extends` may not escape and against which
 * `base` is resolved. Returns null when the file doesn't exist; throws when
 * a config it extends is missing.
 */
export async function loadPloyConfigFile(
	rootDir: string,
	configPath: string,
): Promise<LoadedPloyConfigFile | null> {
	const relPath = toRootRelative(rootDir, configPath);
	const content = await readFileIfExists(join(rootDir, relPath));
	const config =
		content === null ? null : parsePloyConfigContent(content, relPath);
	if (!config) {
		return null;
	}
	const resolved = await resolvePloyConfigExtends(config, relPath, (path) =>
		readFileIfExists(join(rootDir, path)),
	);
	return toLoadedFile(rootDir, relPath, resolved);
}

/** Synchronous variant of {@link loadPloyConfigFile}. */
export function loadPloyConfigFileSync(
	rootDir: string,
	configPath: string,
): LoadedPloyConfigFile | null {
	const relPath = toRootRelative(rootDir, configPath);
	const content = readFileIfExistsSync(join(rootDir, relPath));
	const config =
		content === null ? null : parsePloyConfigContent(content, relPath);
	if (!config) {
		return null;
	}
	const resolved = resolvePloyConfigExtendsSync(config, relPath, (path) =>
		readFileIfExistsSync(join(rootDir, path)),
	);
	return toLoadedFile(rootDir, relPath, resolved);
}

/**
 * Returns the root that local `extends` chains resolve within: the closest
 * ancestor holding a `.git` entry, else the filesystem root.
 */
export function findLocalConfigRoot(dir: string): string {
	let current = resolve(dir);
	for (;;) {
		if (existsSync(join(current, ".git"))) {
			return current;
		}
		const parent = dirname(current);
		if (parent === current) {
			return parse(current).root;
		}
		current = parent;
	}
}

/**
 * Environment variable naming the ploy.yaml to use when a reader isn't given
 * an explicit path. `ploy dev -c` and the deployment builder set it so tools
 * running in child processes (the Vite plugin, `ploy build`) read the same
 * config as their parent instead of the `ploy.yaml` in the app directory.
 */
export const PLOY_CONFIG_ENV = "PLOY_CONFIG";

export function localConfigFile(
	projectDir: string,
	configPath?: string,
): string {
	return resolve(
		projectDir,
		configPath ?? process.env[PLOY_CONFIG_ENV] ?? "ploy.yaml",
	);
}

/**
 * Reads a local ploy.yaml (default: `$PLOY_CONFIG`, else
 * `<projectDir>/ploy.yaml`) with its `extends` chain resolved within the
 * enclosing repository.
 */
export async function readLocalPloyConfigFile(
	projectDir: string,
	configPath?: string,
): Promise<LoadedPloyConfigFile | null> {
	const fullPath = localConfigFile(projectDir, configPath);
	const rootDir = findLocalConfigRoot(dirname(fullPath));
	return await loadPloyConfigFile(rootDir, relative(rootDir, fullPath));
}

/** Synchronous variant of {@link readLocalPloyConfigFile}. */
export function readLocalPloyConfigFileSync(
	projectDir: string,
	configPath?: string,
): LoadedPloyConfigFile | null {
	const fullPath = localConfigFile(projectDir, configPath);
	const rootDir = findLocalConfigRoot(dirname(fullPath));
	return loadPloyConfigFileSync(rootDir, relative(rootDir, fullPath));
}
