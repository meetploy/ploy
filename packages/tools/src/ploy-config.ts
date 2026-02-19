import { readFile, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import { parse as parseYaml } from "yaml";

const readFileAsync = promisify(readFile);

export type PloyConfigKind = "nextjs" | "static" | "dynamic" | "worker";

/**
 * Configuration for Ploy Auth - managed authentication for deployed applications.
 */
export interface PloyAuthConfig {
	/**
	 * The D1 database binding name for storing auth data (e.g., "AUTH_DB").
	 * Must be uppercase with underscores.
	 */
	binding: string;
}

export interface PloyConfig {
	kind?: PloyConfigKind;
	build?: string;
	out?: string;
	main?: string;
	base?: string;
	monorepo?: boolean;
	ai?: boolean;
	db?: Record<string, string>;
	queue?: Record<string, string>;
	cache?: Record<string, string>;
	workflow?: Record<string, string>;
	auth?: PloyAuthConfig;
	compatibility_flags?: string[];
	compatibility_date?: string;
}

/**
 * Default compatibility flags for worker builds.
 */
export const DEFAULT_COMPATIBILITY_FLAGS = ["nodejs_compat_v2"];

/**
 * Default compatibility date for worker builds.
 */
export const DEFAULT_COMPATIBILITY_DATE = "2025-04-02";

/**
 * Returns the compatibility flags to use, merging defaults with config-specified flags.
 * Config flags are appended to the default flags.
 */
export function getCompatibilityFlags(config: PloyConfig): string[] {
	if (!config.compatibility_flags || config.compatibility_flags.length === 0) {
		return DEFAULT_COMPATIBILITY_FLAGS;
	}
	// Merge defaults with config flags, deduplicating
	const allFlags = [
		...DEFAULT_COMPATIBILITY_FLAGS,
		...config.compatibility_flags,
	];
	return [...new Set(allFlags)];
}

/**
 * Returns the compatibility date to use.
 * Uses config-specified date if provided, otherwise returns the default.
 */
export function getCompatibilityDate(config: PloyConfig): string {
	return config.compatibility_date || DEFAULT_COMPATIBILITY_DATE;
}

export interface PloyConfigValidationOptions {
	/**
	 * Whether to require the kind field. If false, kind is optional.
	 * Default: false
	 */
	requireKind?: boolean;
	/**
	 * Whether to require a build command for static kind.
	 * Default: true
	 */
	requireBuildForStatic?: boolean;
	/**
	 * Allowed values for the kind field.
	 * Default: ["nextjs", "static", "dynamic", "worker"]
	 */
	allowedKinds?: PloyConfigKind[];
}

const BINDING_NAME_REGEX = /^[A-Z][A-Z0-9_]*$/;
const RESOURCE_NAME_REGEX = /^[a-z][a-z0-9_]*$/;

/**
 * Validates binding names and resource names in the config.
 */
function validateBindings(
	bindings: Record<string, string> | undefined,
	bindingType: string,
	configFile: string,
): void {
	if (bindings === undefined) {
		return;
	}

	if (typeof bindings !== "object" || bindings === null) {
		throw new Error(`'${bindingType}' in ${configFile} must be an object`);
	}

	for (const [bindingName, resourceName] of Object.entries(bindings)) {
		if (!BINDING_NAME_REGEX.test(bindingName)) {
			throw new Error(
				`Invalid ${bindingType} binding name '${bindingName}' in ${configFile}. ` +
					`Binding names must be uppercase with underscores (e.g., DB, USERS_DB)`,
			);
		}

		if (typeof resourceName !== "string") {
			throw new Error(
				`${bindingType} binding '${bindingName}' in ${configFile} must have a string value`,
			);
		}

		if (!RESOURCE_NAME_REGEX.test(resourceName)) {
			throw new Error(
				`Invalid ${bindingType} resource name '${resourceName}' for binding '${bindingName}' in ${configFile}. ` +
					`Resource names must be lowercase with underscores (e.g., default, users_db)`,
			);
		}
	}
}

/**
 * Validates a relative path field in the config.
 */
function validateRelativePath(
	path: string | undefined,
	fieldName: string,
	configFile: string,
): string | undefined {
	if (path === undefined) {
		return undefined;
	}

	if (typeof path !== "string") {
		throw new Error(`'${fieldName}' in ${configFile} must be a string`);
	}

	// Normalize the path (remove trailing slash)
	const normalized = path.replace(/\/+$/, "");

	if (normalized.startsWith("/")) {
		throw new Error(
			`'${fieldName}' in ${configFile} must be a relative path, not absolute`,
		);
	}

	if (normalized.includes("..")) {
		throw new Error(
			`'${fieldName}' in ${configFile} cannot contain path traversal (..)`,
		);
	}

	return normalized;
}

/**
 * Validates and normalizes a PloyConfig object.
 * @param config The config to validate
 * @param configFile The config file name for error messages (default: "ploy.yaml")
 * @param options Validation options
 * @returns The validated and normalized config
 * @throws Error if the config is invalid
 */
export function validatePloyConfig(
	config: PloyConfig,
	configFile = "ploy.yaml",
	options: PloyConfigValidationOptions = {},
): PloyConfig {
	const {
		requireKind = false,
		requireBuildForStatic = true,
		allowedKinds = ["nextjs", "static", "dynamic", "worker"],
	} = options;

	const validatedConfig = { ...config };

	// Validate kind
	if (requireKind && !config.kind) {
		throw new Error(`Missing required field 'kind' in ${configFile}`);
	}

	if (config.kind !== undefined) {
		if (!allowedKinds.includes(config.kind)) {
			throw new Error(
				`Invalid kind '${config.kind}' in ${configFile}. Must be one of: ${allowedKinds.join(", ")}`,
			);
		}
	}

	// Validate that build command is provided for static kind
	if (requireBuildForStatic && config.kind === "static" && !config.build) {
		throw new Error(
			`Build command is required when kind is 'static' in ${configFile}`,
		);
	}

	// Validate build command type
	if (config.build !== undefined && typeof config.build !== "string") {
		throw new Error(`'build' in ${configFile} must be a string`);
	}

	// Validate path fields
	validatedConfig.out = validateRelativePath(config.out, "out", configFile);
	validatedConfig.base = validateRelativePath(config.base, "base", configFile);
	validatedConfig.main = validateRelativePath(config.main, "main", configFile);

	// Validate binding configurations
	validateBindings(config.db, "db", configFile);
	validateBindings(config.queue, "queue", configFile);
	validateBindings(config.cache, "cache", configFile);
	validateBindings(config.workflow, "workflow", configFile);

	// Validate boolean fields
	if (config.ai !== undefined && typeof config.ai !== "boolean") {
		throw new Error(`'ai' in ${configFile} must be a boolean`);
	}

	if (config.monorepo !== undefined && typeof config.monorepo !== "boolean") {
		throw new Error(`'monorepo' in ${configFile} must be a boolean`);
	}

	// Validate compatibility_flags
	if (config.compatibility_flags !== undefined) {
		if (!Array.isArray(config.compatibility_flags)) {
			throw new Error(
				`'compatibility_flags' in ${configFile} must be an array of strings`,
			);
		}
		for (const flag of config.compatibility_flags) {
			if (typeof flag !== "string") {
				throw new Error(
					`'compatibility_flags' in ${configFile} must contain only strings`,
				);
			}
		}
	}

	// Validate compatibility_date
	if (config.compatibility_date !== undefined) {
		if (typeof config.compatibility_date !== "string") {
			throw new Error(
				`'compatibility_date' in ${configFile} must be a string in YYYY-MM-DD format`,
			);
		}
		// Validate date format (YYYY-MM-DD)
		if (!/^\d{4}-\d{2}-\d{2}$/.test(config.compatibility_date)) {
			throw new Error(
				`'compatibility_date' in ${configFile} must be in YYYY-MM-DD format (e.g., 2025-04-02)`,
			);
		}
	}

	// Validate auth configuration
	if (config.auth !== undefined) {
		if (typeof config.auth !== "object" || config.auth === null) {
			throw new Error(`'auth' in ${configFile} must be an object`);
		}

		if (!config.auth.binding) {
			throw new Error(
				`'auth.binding' is required in ${configFile} when auth is configured`,
			);
		}

		if (typeof config.auth.binding !== "string") {
			throw new Error(`'auth.binding' in ${configFile} must be a string`);
		}

		if (!BINDING_NAME_REGEX.test(config.auth.binding)) {
			throw new Error(
				`Invalid auth binding name '${config.auth.binding}' in ${configFile}. ` +
					`Binding names must be uppercase with underscores (e.g., AUTH_DB, AUTH)`,
			);
		}
	}

	return validatedConfig;
}

/**
 * Reads and parses ploy.yaml from a directory asynchronously.
 * @param projectDir The directory containing ploy.yaml
 * @param configPath Optional custom config file name (default: "ploy.yaml")
 * @returns The parsed config or null if file doesn't exist
 */
export async function readPloyConfig(
	projectDir: string,
	configPath?: string,
): Promise<PloyConfig | null> {
	const configFile = configPath || "ploy.yaml";
	const fullPath = join(projectDir, configFile);

	try {
		const content = await readFileAsync(fullPath, "utf-8");
		return parseYaml(content) as PloyConfig;
	} catch (error) {
		if (error && typeof error === "object" && "code" in error) {
			if (error.code === "ENOENT") {
				return null;
			}
		}
		throw error;
	}
}

/**
 * Reads and parses ploy.yaml from a directory synchronously.
 * @param projectDir The directory containing ploy.yaml
 * @param configPath Optional custom config file name (default: "ploy.yaml")
 * @returns The parsed config
 * @throws Error if the file doesn't exist
 */
export function readPloyConfigSync(
	projectDir: string,
	configPath?: string,
): PloyConfig {
	const configFile = configPath || "ploy.yaml";
	const fullPath = join(projectDir, configFile);

	if (!existsSync(fullPath)) {
		throw new Error(`Config file not found: ${fullPath}`);
	}

	const content = readFileSync(fullPath, "utf-8");
	return parseYaml(content) as PloyConfig;
}

/**
 * Reads, parses, and validates ploy.yaml from a directory asynchronously.
 * @param projectDir The directory containing ploy.yaml
 * @param configPath Optional custom config file name (default: "ploy.yaml")
 * @param validationOptions Optional validation options
 * @returns The validated config or null if file doesn't exist
 */
export async function readAndValidatePloyConfig(
	projectDir: string,
	configPath?: string,
	validationOptions?: PloyConfigValidationOptions,
): Promise<PloyConfig | null> {
	const configFile = configPath || "ploy.yaml";
	const config = await readPloyConfig(projectDir, configPath);

	if (!config) {
		return null;
	}

	return validatePloyConfig(config, configFile, validationOptions);
}

/**
 * Reads, parses, and validates ploy.yaml from a directory synchronously.
 * @param projectDir The directory containing ploy.yaml
 * @param configPath Optional custom config file name (default: "ploy.yaml")
 * @param validationOptions Optional validation options
 * @returns The validated config
 * @throws Error if the file doesn't exist or validation fails
 */
export function readAndValidatePloyConfigSync(
	projectDir: string,
	configPath?: string,
	validationOptions?: PloyConfigValidationOptions,
): PloyConfig {
	const configFile = configPath || "ploy.yaml";
	const config = readPloyConfigSync(projectDir, configPath);
	return validatePloyConfig(config, configFile, validationOptions);
}

/**
 * Checks if a PloyConfig has any bindings configured.
 */
export function hasBindings(config: PloyConfig): boolean {
	return !!(
		config.db ||
		config.queue ||
		config.cache ||
		config.workflow ||
		config.ai ||
		config.auth
	);
}

/**
 * Gets the worker entry point from config or default locations.
 * @param projectDir The project directory
 * @param config The ploy config
 * @returns The entry point path
 * @throws Error if no entry point is found
 */
export function getWorkerEntryPoint(
	projectDir: string,
	config: PloyConfig,
): string {
	if (config.main) {
		return join(projectDir, config.main);
	}

	const defaultPaths = [
		join(projectDir, "index.ts"),
		join(projectDir, "index.js"),
		join(projectDir, "src", "index.ts"),
		join(projectDir, "src", "index.js"),
	];

	for (const path of defaultPaths) {
		if (existsSync(path)) {
			return path;
		}
	}

	throw new Error(
		"Could not find worker entry point. Specify 'main' in ploy.yaml",
	);
}
