import { posix } from "node:path";

import { parse as parseYaml } from "yaml";

import type { PloyConfig } from "./ploy-config.js";

/** Maximum number of `extends` hops from a ploy.yaml to its top-most parent. */
export const MAX_PLOY_CONFIG_EXTENDS_DEPTH = 5;

/**
 * Binding maps are merged per binding key when a config `extends` another;
 * a child sets `KEY: null` to drop an inherited binding.
 */
const MERGED_BINDING_MAPS = [
	"db",
	"queue",
	"cache",
	"state",
	"fs",
	"sandbox",
	"workflow",
	"cron",
	"timer",
] as const;

/**
 * Fields that identify one concrete project and are never inherited, so a
 * variant doesn't clash with its parent's project name or dev port.
 */
const NON_INHERITED_FIELDS = ["name", "dev", "extends"] as const;

export interface ResolvedPloyConfig {
	/** The merged config. `extends` is resolved and removed. */
	config: PloyConfig;
	/** Root-relative POSIX paths of every config in the chain, leaf first. */
	chain: string[];
	/**
	 * Root-relative POSIX directory the app is built from ("." for the root):
	 * the merged `base` when set, otherwise the directory of the top-most
	 * config in the chain.
	 */
	appDir: string;
}

type RawPloyConfig = Record<string, unknown>;

/** Parses ploy.yaml content; returns null for an empty document. */
export function parsePloyConfigContent(
	content: string,
	configPath: string,
): PloyConfig | null {
	const parsed: unknown = parseYaml(content);
	if (parsed === null || parsed === undefined) {
		return null;
	}
	if (typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`${configPath} must be a YAML mapping`);
	}
	return parsed as PloyConfig;
}

function dirOf(configPath: string): string {
	return posix.dirname(configPath);
}

function resolveExtendsTarget(
	config: PloyConfig,
	configPath: string,
	chain: string[],
): string | null {
	const target = (config as RawPloyConfig).extends;
	if (target === undefined || target === null) {
		return null;
	}
	if (typeof target !== "string" || target.trim() === "") {
		throw new Error(`'extends' in ${configPath} must be a non-empty string`);
	}
	if (target.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(target)) {
		throw new Error(
			`'extends' in ${configPath} must be a relative path, not absolute`,
		);
	}

	const resolved = posix.normalize(
		posix.join(dirOf(configPath), target.replace(/\\/g, "/")),
	);
	if (resolved === ".." || resolved.startsWith("../")) {
		throw new Error(
			`'extends: ${target}' in ${configPath} points outside the repository`,
		);
	}
	if (chain.includes(resolved)) {
		throw new Error(
			`Circular 'extends' in ${configPath}: ${[...chain, resolved].join(" -> ")}`,
		);
	}
	if (chain.length > MAX_PLOY_CONFIG_EXTENDS_DEPTH) {
		throw new Error(
			`'extends' chain starting at ${chain[0]} is deeper than ${String(MAX_PLOY_CONFIG_EXTENDS_DEPTH)} levels`,
		);
	}
	return resolved;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Merges `child` over the config it extends. Scalars, objects and arrays
 * are replaced wholesale; binding maps merge per key, with `null` removing
 * an inherited binding. `name`, `dev` and `extends` are not inherited.
 * An inherited `migrations` path is rebased so it keeps pointing at the
 * same directory from the child's location.
 */
export function mergeExtendedPloyConfig(
	parent: PloyConfig,
	parentPath: string,
	child: PloyConfig,
	childPath: string,
): PloyConfig {
	const merged = new Map<string, unknown>(
		Object.entries(parent as RawPloyConfig).filter(
			([key]) => !(NON_INHERITED_FIELDS as readonly string[]).includes(key),
		),
	);

	if (typeof parent.migrations === "string") {
		merged.set(
			"migrations",
			posix.relative(
				dirOf(childPath),
				posix.join(dirOf(parentPath), parent.migrations),
			) || ".",
		);
	}

	for (const [key, value] of Object.entries(child as RawPloyConfig)) {
		if (key === "extends") {
			continue;
		}

		if (
			(MERGED_BINDING_MAPS as readonly string[]).includes(key) &&
			isPlainObject(value)
		) {
			const inherited = merged.get(key);
			const bindings = Object.entries({
				...(isPlainObject(inherited) ? inherited : {}),
				...value,
			}).filter(([, resource]) => resource !== null);
			if (bindings.length > 0) {
				merged.set(key, Object.fromEntries(bindings));
			} else {
				merged.delete(key);
			}
			continue;
		}

		if (value === null) {
			merged.delete(key);
		} else {
			merged.set(key, value);
		}
	}

	return Object.fromEntries(merged) as PloyConfig;
}

function finalize(
	configs: Array<{ path: string; config: PloyConfig }>,
): ResolvedPloyConfig {
	const chain = configs.map((entry) => entry.path);
	const top = configs[configs.length - 1];

	let config: PloyConfig = top.config;
	if (configs.length === 1) {
		config = { ...config };
		delete (config as RawPloyConfig).extends;
	}
	for (let i = configs.length - 2; i >= 0; i--) {
		config = mergeExtendedPloyConfig(
			config,
			configs[i + 1].path,
			configs[i].config,
			configs[i].path,
		);
	}

	const appDir =
		typeof config.base === "string" && config.base !== ""
			? posix.normalize(config.base.replace(/\/+$/, ""))
			: dirOf(top.path);

	return { config, chain, appDir };
}

function missingParentError(target: string, from: string): Error {
	return new Error(
		`'extends' in ${from} points to ${target}, which does not exist`,
	);
}

/**
 * Resolves the `extends` chain of an already-parsed ploy.yaml. Paths are
 * POSIX and relative to a root (the repository or project root) that
 * `extends` may not escape. `load` returns a file's content, or null when
 * it doesn't exist.
 */
export async function resolvePloyConfigExtends(
	config: PloyConfig,
	configPath: string,
	load: (path: string) => Promise<string | null>,
): Promise<ResolvedPloyConfig> {
	const leafPath = posix.normalize(configPath);
	const configs = [{ path: leafPath, config }];
	let current = configs[0];

	for (;;) {
		const target = resolveExtendsTarget(
			current.config,
			current.path,
			configs.map((entry) => entry.path),
		);
		if (target === null) {
			break;
		}
		// eslint-disable-next-line no-await-in-loop
		const content = await load(target);
		if (content === null) {
			throw missingParentError(target, current.path);
		}
		current = {
			path: target,
			config: parsePloyConfigContent(content, target) ?? {},
		};
		configs.push(current);
	}

	return finalize(configs);
}

/** Synchronous variant of {@link resolvePloyConfigExtends}. */
export function resolvePloyConfigExtendsSync(
	config: PloyConfig,
	configPath: string,
	load: (path: string) => string | null,
): ResolvedPloyConfig {
	const leafPath = posix.normalize(configPath);
	const configs = [{ path: leafPath, config }];
	let current = configs[0];

	for (;;) {
		const target = resolveExtendsTarget(
			current.config,
			current.path,
			configs.map((entry) => entry.path),
		);
		if (target === null) {
			break;
		}
		const content = load(target);
		if (content === null) {
			throw missingParentError(target, current.path);
		}
		current = {
			path: target,
			config: parsePloyConfigContent(content, target) ?? {},
		};
		configs.push(current);
	}

	return finalize(configs);
}
