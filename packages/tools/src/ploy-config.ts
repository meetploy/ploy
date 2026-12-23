import { readFile, readFileSync, existsSync } from "node:fs";
import {
	access,
	unlink as unlinkFile,
	writeFile as writeFileAsync,
} from "node:fs/promises";
import {
	dirname,
	isAbsolute,
	join,
	parse,
	relative,
	resolve,
	sep,
} from "node:path";
import { promisify } from "node:util";

import {
	AUTH_VERIFICATION_LINK_SIGN_IN_MODES,
	FS_PLATFORM_MAX_OBJECT_SIZE,
	isSenderAllowed,
	normalizeEmailPattern,
	parseCronExpression,
	parseByteSize,
	parseMailbox,
	validateDeploySkipMarkers,
	validateIgnoredBranchesPattern,
	validateEmailCompose,
} from "@meetploy/shared";

import {
	parsePloyConfigContent,
	resolvePloyConfigExtends,
	resolvePloyConfigExtendsSync,
	type ResolvedPloyConfig,
} from "./ploy-config-extends.js";

import type {
	AuthVerificationLinkSignIn,
	EmailComposeConfig,
} from "@meetploy/shared";

/**
 * Service binding config that targets another project in the same
 * organization. A service binding value can be either a simple project name
 * or an object with the project name and options.
 */
export interface ServiceBindingConfig {
	/** Name of the target project in the same organization. */
	project: string;
	/**
	 * Branch whose latest successful deployment the binding resolves to.
	 * Defaults to the target project's production (default branch) deployment.
	 */
	branch?: string;
}

/** A service binding value: either a target project name or a config object. */
export type ServiceBindingValue = string | ServiceBindingConfig;

/**
 * Returns the target project name for a service binding value.
 */
export function getServiceProject(value: ServiceBindingValue): string {
	return typeof value === "string" ? value : value.project;
}

/**
 * Returns the branch a service binding targets, or undefined to use the
 * target project's production deployment.
 */
export function getServiceBranch(
	value: ServiceBindingValue,
): string | undefined {
	return typeof value === "string" ? undefined : value.branch;
}

const readFileAsync = promisify(readFile);

export type PloyConfigKind = "nextjs" | "static" | "dynamic" | "worker";

/**
 * Configuration for Ploy Auth - managed authentication for deployed applications.
 */
export interface PloyAuthConfig {
	/**
	 * The database binding name for storing auth data (e.g., "AUTH_DB").
	 * Must be uppercase with underscores.
	 */
	binding: string;
	/** Seed new production auth bindings only; defaults false. Dashboard settings win on redeploy. */
	allow_signups?: boolean;
	/** Seed new production auth bindings only; defaults true. Dashboard settings win on redeploy. */
	require_email_verification?: boolean;
	/** Seed new production auth bindings only; defaults `any_browser`. Dashboard settings win on redeploy. */
	verification_link_sign_in?: AuthVerificationLinkSignIn;
}

/**
 * Configuration for Ploy Email: sending from worker code.
 */
export interface PloyEmailConfig {
	/** Binding name for sending, e.g. `EMAIL` for `env.EMAIL.send()`. */
	binding?: string;
	/** Default sender, e.g. `Acme <hello@acme.ploy.email>`. */
	from?: string;
	/**
	 * Senders the worker may use: exact addresses or `*@domain`. When unset,
	 * any address on a verified domain of the organization is allowed.
	 */
	allowed_from?: string[];
	/**
	 * Addresses (`support@acme.ploy.email`) or whole domains (`*@in.acme.com`)
	 * whose mail is delivered to the worker's `email()` handler.
	 */
	receive?: string[];
	/**
	 * Gives the project a private receive-only address
	 * (`<random>@in.ploy.email`) delivered to its `email()` handler. Works
	 * without email access.
	 */
	inbox?: boolean;
	/** Explicit authenticated inbox-originated sending; omitted disables it. */
	compose?: EmailComposeConfig;
}

/** Maximum user-configurable workflow timeout: 60 minutes. */
export const MAX_WORKFLOW_TIMEOUT_S = 60 * 60;

/** Default user-configurable workflow timeout: 10 minutes. */
export const DEFAULT_WORKFLOW_TIMEOUT_S = 10 * 60;

/** Default user-configurable step timeout: 2 minutes. */
export const DEFAULT_STEP_TIMEOUT_S = 2 * 60;

/** Default number of retries per step on error. */
export const DEFAULT_RETRIES = 3;

/**
 * Extended workflow binding config that supports per-workflow options.
 * A workflow binding value can be either a simple resource name string
 * or an object with name and options.
 */
export interface WorkflowBindingConfig {
	/** The workflow resource name (lowercase with underscores). */
	name: string;
	/** Maximum execution time for this workflow in seconds (default: 600, max: 3600). */
	timeout?: number;
	/** Maximum execution time for each step in seconds (default: 120). */
	step_timeout?: number;
	/** Number of retries per step on error (default: 3). Set to 0 to disable retries. */
	retries?: number;
}

/** A workflow binding value: either a simple name or a config object. */
export type WorkflowBindingValue = string | WorkflowBindingConfig;

/** File storage binding with options. */
export interface FileStorageBindingConfig {
	/** The file storage resource name. */
	name: string;
	/** Largest object the binding accepts, e.g. `10MB` (default 100MB). */
	max_object_size?: string | number;
}

/** A file storage binding value: either a simple name or a config object. */
export type FileStorageBindingValue = string | FileStorageBindingConfig;

/** Returns the resource name for a file storage binding value. */
export function getFileStorageName(value: FileStorageBindingValue): string {
	return typeof value === "string" ? value : value.name;
}

/**
 * Returns the largest object (in bytes) a file storage binding accepts, or
 * undefined to use the default.
 */
export function getFileStorageMaxObjectSize(
	value: FileStorageBindingValue,
): number | undefined {
	return typeof value === "string" || value.max_object_size === undefined
		? undefined
		: parseByteSize(value.max_object_size);
}

/**
 * Returns the resource name for a workflow binding value.
 */
export function getWorkflowName(value: WorkflowBindingValue): string {
	return typeof value === "string" ? value : value.name;
}

/**
 * Returns the workflow timeout (in seconds) for a workflow binding value,
 * or undefined to use the default.
 */
export function getWorkflowTimeout(
	value: WorkflowBindingValue,
): number | undefined {
	return typeof value === "string" ? undefined : value.timeout;
}

/**
 * Returns the step timeout (in seconds) for a workflow binding value,
 * or undefined to use the default.
 */
export function getWorkflowStepTimeout(
	value: WorkflowBindingValue,
): number | undefined {
	return typeof value === "string" ? undefined : value.step_timeout;
}

/**
 * Returns the number of retries for a workflow binding value,
 * or undefined to use the default.
 */
export function getWorkflowRetries(
	value: WorkflowBindingValue,
): number | undefined {
	return typeof value === "string" ? undefined : value.retries;
}

export type PloyLogLevel = "trace" | "debug" | "info" | "warn" | "error";

export type AssetNotFoundHandling =
	| "none"
	| "404-page"
	| "single-page-application";

export interface PloyAssetsConfig {
	binding?: string;
	not_found_handling?: AssetNotFoundHandling;
	run_worker_first?: boolean | string[];
	/**
	 * Directory of static assets to upload alongside the worker, relative to
	 * the project directory. Used by dynamic (simple worker) builds where no
	 * framework emits an asset directory automatically — e.g. a react-router
	 * worker whose client bundle lands in `build/client`.
	 */
	directory?: string;
}

export type WranglerAssetsConfig = PloyAssetsConfig;

export interface WranglerD1DatabaseConfig {
	binding: string;
	database_name: string;
	database_id?: string;
	preview_database_id?: string;
	remote?: boolean;
}

export interface WranglerConfig {
	name?: string;
	main?: string;
	compatibility_date?: string;
	compatibility_flags?: string[];
	assets?: WranglerAssetsConfig;
	d1_databases?: WranglerD1DatabaseConfig[];
	[key: string]: unknown;
}

export interface PloyDevOptions {
	port?: number;
	host?: string;
}

export interface PloyConfig {
	// Path to another ploy.yaml this one extends, relative to this file.
	// Resolved (and removed) when the config is read.
	extends?: string;
	kind?: PloyConfigKind;
	name?: string;
	// Ploy project ID that `ploy push` and `ploy git remote` target when no
	// --project flag is given.
	project?: string;
	build?: string;
	out?: string;
	main?: string;
	base?: string;
	// Directory holding DB migrations, relative to this ploy.yaml. Defaults to
	// `migrations/` next to the project.
	migrations?: string;
	dev?: PloyDevOptions;
	ai?: boolean;
	agentSDK?: boolean;
	/** Generate version-matched AI coding-agent instructions during ploy dev. */
	agentRules?: boolean;
	// Skew protection pins a client's framework-managed requests to the exact
	// deployment that served its initial page load. Enabled by default; set to
	// false to opt out.
	skew_protection?: boolean;
	log_level?: PloyLogLevel;
	db?: Record<string, string>;
	queue?: Record<string, string>;
	cache?: Record<string, string>;
	state?: Record<string, string>;
	fs?: Record<string, FileStorageBindingValue>;
	// Sandbox namespace bindings: bindingName -> container image (image is
	// reserved for future use; the control plane currently uses its default).
	sandbox?: Record<string, string>;
	// Service bindings: bindingName -> target project in the same organization.
	// env.<bindingName>.fetch() invokes that project's deployment internally.
	service?: Record<string, ServiceBindingValue>;
	workflow?: Record<string, WorkflowBindingValue>;
	cron?: Record<string, string>;
	timer?: Record<string, string>;
	auth?: PloyAuthConfig;
	email?: PloyEmailConfig;
	assets?: PloyAssetsConfig;
	compatibility_flags?: string[];
	compatibility_date?: string;
	deploy?: PloyDeployConfig;
	nextjs?: PloyNextJsConfig;
}

export interface PloyDeployConfig {
	// Regular expression; pushes to a matching branch are not deployed.
	ignored_branches?: string;
	// Commit message markers that skip a deployment, in addition to the
	// built-in [skip deploy], [skip ci] and [skip].
	skip_markers?: string[];
}

export function validateDeployConfig(
	deploy: PloyDeployConfig | undefined,
	configFile: string,
): void {
	if (deploy === undefined) {
		return;
	}
	if (deploy === null || typeof deploy !== "object" || Array.isArray(deploy)) {
		throw new Error(`'deploy' in ${configFile} must be a mapping`);
	}
	if (deploy.ignored_branches !== undefined) {
		if (typeof deploy.ignored_branches !== "string") {
			throw new Error(
				`'deploy.ignored_branches' in ${configFile} must be a string`,
			);
		}
		const error = validateIgnoredBranchesPattern(deploy.ignored_branches);
		if (error) {
			throw new Error(`'deploy.ignored_branches' in ${configFile}: ${error}`);
		}
	}
	if (deploy.skip_markers !== undefined) {
		if (
			!Array.isArray(deploy.skip_markers) ||
			deploy.skip_markers.some((marker) => typeof marker !== "string")
		) {
			throw new Error(
				`'deploy.skip_markers' in ${configFile} must be a list of strings`,
			);
		}
		const error = validateDeploySkipMarkers(deploy.skip_markers);
		if (error) {
			throw new Error(`'deploy.skip_markers' in ${configFile}: ${error}`);
		}
	}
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
	return config.compatibility_date ?? DEFAULT_COMPATIBILITY_DATE;
}

function hasPackageDependency(
	projectDir: string,
	packageName: string,
): boolean {
	const packageJsonPath = join(projectDir, "package.json");
	if (!existsSync(packageJsonPath)) {
		return false;
	}

	try {
		const packageJson = JSON.parse(
			readFileSync(packageJsonPath, "utf-8"),
		) as Record<string, unknown>;
		const dependencies = {
			...((packageJson.dependencies ?? {}) as Record<string, string>),
			...((packageJson.devDependencies ?? {}) as Record<string, string>),
		};
		return packageName in dependencies;
	} catch {
		return false;
	}
}

export function hasPackageDependencyInAncestors(
	projectDir: string,
	packageName: string,
): boolean {
	let currentDir = projectDir;

	while (true) {
		if (hasPackageDependency(currentDir, packageName)) {
			return true;
		}

		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) {
			return false;
		}

		currentDir = parentDir;
	}
}

export function inferCloudflareViteMain(projectDir: string): string | null {
	if (hasPackageDependencyInAncestors(projectDir, "@tanstack/react-start")) {
		return "@tanstack/react-start/server-entry";
	}

	const workerCandidates = [
		"worker/index.ts",
		"worker/index.js",
		"worker/index.mts",
		"worker/index.mjs",
	];

	for (const candidate of workerCandidates) {
		if (existsSync(join(projectDir, candidate))) {
			return `./${candidate}`;
		}
	}

	return null;
}

export function getWranglerConfigFromPloy(
	config: PloyConfig,
	options: {
		projectDir?: string;
		name?: string;
		main?: string;
	} = {},
): WranglerConfig {
	const wranglerConfig: WranglerConfig = {};
	const main =
		options.main ??
		config.main ??
		(options.projectDir ? inferCloudflareViteMain(options.projectDir) : null);
	const compatibilityFlags = getCompatibilityFlags(config);
	const compatibilityDate = getCompatibilityDate(config);

	if (options.name) {
		wranglerConfig.name = options.name;
	}

	if (main) {
		wranglerConfig.main = main;
	}

	wranglerConfig.compatibility_date = compatibilityDate;
	wranglerConfig.compatibility_flags = compatibilityFlags;

	if (config.assets) {
		wranglerConfig.assets = { ...config.assets };
	}

	if (config.db) {
		wranglerConfig.d1_databases = Object.entries(config.db).map(
			([binding, databaseName]) => ({
				binding,
				database_name: databaseName,
			}),
		);
	}

	return wranglerConfig;
}

export interface TemporaryWranglerConfigHandle {
	cleanup: () => Promise<void>;
	created: boolean;
	path?: string;
}

export async function ensureTemporaryWranglerConfig(
	projectDir: string,
	config: PloyConfig,
	options: {
		name?: string;
		main?: string;
	} = {},
): Promise<TemporaryWranglerConfigHandle> {
	const existingPaths = [
		join(projectDir, "wrangler.json"),
		join(projectDir, "wrangler.jsonc"),
		join(projectDir, "wrangler.toml"),
	];

	for (const existingPath of existingPaths) {
		try {
			await access(existingPath);
			return {
				cleanup: async () => {},
				created: false,
				path: existingPath,
			};
		} catch {
			// Continue checking.
		}
	}

	const wranglerConfig = getWranglerConfigFromPloy(config, {
		...options,
		projectDir,
	});
	if (
		wranglerConfig.main === undefined &&
		wranglerConfig.assets === undefined
	) {
		return {
			cleanup: async () => {},
			created: false,
		};
	}

	const tempConfigPath = join(projectDir, "wrangler.json");
	await writeFileAsync(
		tempConfigPath,
		JSON.stringify(wranglerConfig, null, "\t"),
		"utf-8",
	);

	return {
		cleanup: async () => {
			try {
				await unlinkFile(tempConfigPath);
			} catch {
				// Ignore cleanup errors.
			}
		},
		created: true,
		path: tempConfigPath,
	};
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
const PROJECT_NAME_REGEX = /^[a-z0-9][a-z0-9-]*$/;
const RESOURCE_NAME_REGEX = /^[a-z][a-z0-9_]*$/;

function validateReservedBindingName(
	bindingName: string,
	bindingType: string,
	configFile: string,
): void {
	if (!bindingName.startsWith("PLOY_")) {
		return;
	}

	throw new Error(
		`Reserved ${bindingType} binding name '${bindingName}' in ${configFile}. ` +
			`Bindings starting with 'PLOY_' are managed by Ploy and cannot be defined in ploy.yaml.`,
	);
}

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

	for (const [bindingName, resourceName] of Object.entries(bindings)) {
		if (!BINDING_NAME_REGEX.test(bindingName)) {
			throw new Error(
				`Invalid ${bindingType} binding name '${bindingName}' in ${configFile}. ` +
					`Binding names must be uppercase with underscores (e.g., DB, USERS_DB)`,
			);
		}
		validateReservedBindingName(bindingName, bindingType, configFile);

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

function validateFileStorageBindings(
	bindings: Record<string, FileStorageBindingValue> | undefined,
	configFile: string,
): void {
	if (bindings === undefined) {
		return;
	}
	const names: Record<string, string> = {};
	for (const [bindingName, value] of Object.entries(bindings)) {
		if (typeof value === "object" && value !== null) {
			if (typeof value.name !== "string") {
				throw new Error(
					`fs binding '${bindingName}' in ${configFile} must have a 'name'`,
				);
			}
			if (value.max_object_size !== undefined) {
				let size: number;
				try {
					size = parseByteSize(value.max_object_size);
				} catch {
					throw new Error(
						`'max_object_size' of fs binding '${bindingName}' in ${configFile} must be a size such as 10MB`,
					);
				}
				if (size > FS_PLATFORM_MAX_OBJECT_SIZE) {
					throw new Error(
						`'max_object_size' of fs binding '${bindingName}' in ${configFile} must be at most 5GB`,
					);
				}
			}
		}
		names[bindingName] = getFileStorageName(value);
	}
	validateBindings(names, "fs", configFile);
}

// Basic cron expression regex: 5 fields (minute hour day-of-month month
// day-of-week) or 6 fields (leading seconds field for sub-minute schedules).
// Supports numbers, wildcards (*), ranges (1-5), steps (*/5, 1-30/5), and lists (1,3,5).
const CRON_EXPRESSION_REGEX = /^([*0-9,\-/]+)(\s+[*0-9,\-/]+){4,5}$/;

/**
 * Validates cron bindings in the config.
 * Unlike other bindings, the value is a cron expression (not a resource name).
 */
function validateCronBindings(
	bindings: Record<string, string> | undefined,
	configFile: string,
): void {
	if (bindings === undefined) {
		return;
	}

	for (const [bindingName, cronExpression] of Object.entries(bindings)) {
		if (!BINDING_NAME_REGEX.test(bindingName)) {
			throw new Error(
				`Invalid cron binding name '${bindingName}' in ${configFile}. ` +
					`Binding names must be uppercase with underscores (e.g., HOURLY_CLEANUP, DAILY_REPORT)`,
			);
		}
		validateReservedBindingName(bindingName, "cron", configFile);

		if (typeof cronExpression !== "string") {
			throw new Error(
				`Cron binding '${bindingName}' in ${configFile} must have a string value (cron expression)`,
			);
		}

		const trimmedExpression = cronExpression.trim();
		if (!CRON_EXPRESSION_REGEX.test(trimmedExpression)) {
			throw new Error(
				`Invalid cron expression '${cronExpression}' for binding '${bindingName}' in ${configFile}. ` +
					`Must be a valid cron expression with 5 fields (e.g., "0 * * * *", "*/5 * * * *") ` +
					`or 6 fields with a leading seconds field (e.g., "*/5 * * * * *")`,
			);
		}

		// Fully parse to catch out-of-range values, bad steps, and ranges that
		// the coarse regex above would otherwise allow through.
		try {
			parseCronExpression(trimmedExpression);
		} catch (err) {
			throw new Error(
				`Invalid cron expression '${cronExpression}' for binding '${bindingName}' in ${configFile}. ` +
					(err instanceof Error ? err.message : String(err)),
			);
		}
	}
}

/**
 * Validates workflow bindings in the config.
 * Supports both simple string values (resource name) and object values with options.
 */
function validateWorkflowBindings(
	bindings: Record<string, WorkflowBindingValue> | undefined,
	configFile: string,
): void {
	if (bindings === undefined) {
		return;
	}

	for (const [bindingName, value] of Object.entries(bindings)) {
		if (!BINDING_NAME_REGEX.test(bindingName)) {
			throw new Error(
				`Invalid workflow binding name '${bindingName}' in ${configFile}. ` +
					`Binding names must be uppercase with underscores (e.g., ORDER_FLOW)`,
			);
		}
		validateReservedBindingName(bindingName, "workflow", configFile);

		if (typeof value === "string") {
			if (!RESOURCE_NAME_REGEX.test(value)) {
				throw new Error(
					`Invalid workflow resource name '${value}' for binding '${bindingName}' in ${configFile}. ` +
						`Resource names must be lowercase with underscores (e.g., order_processing)`,
				);
			}
		} else if (typeof value === "object" && value !== null) {
			if (typeof value.name !== "string") {
				throw new Error(
					`Workflow binding '${bindingName}' in ${configFile} must have a 'name' field`,
				);
			}
			if (!RESOURCE_NAME_REGEX.test(value.name)) {
				throw new Error(
					`Invalid workflow resource name '${value.name}' for binding '${bindingName}' in ${configFile}. ` +
						`Resource names must be lowercase with underscores (e.g., order_processing)`,
				);
			}
			if (
				value.timeout !== undefined &&
				(typeof value.timeout !== "number" ||
					!Number.isFinite(value.timeout) ||
					value.timeout <= 0)
			) {
				throw new Error(
					`'timeout' for workflow binding '${bindingName}' in ${configFile} must be a positive number (seconds)`,
				);
			}
			if (
				value.timeout !== undefined &&
				value.timeout > MAX_WORKFLOW_TIMEOUT_S
			) {
				throw new Error(
					`'timeout' for workflow binding '${bindingName}' in ${configFile} exceeds maximum of ${MAX_WORKFLOW_TIMEOUT_S} seconds (60 minutes)`,
				);
			}
			if (value.step_timeout !== undefined) {
				if (
					typeof value.step_timeout !== "number" ||
					!Number.isFinite(value.step_timeout) ||
					value.step_timeout <= 0
				) {
					throw new Error(
						`'step_timeout' for workflow binding '${bindingName}' in ${configFile} must be a positive number (seconds)`,
					);
				}
				if (value.step_timeout > MAX_WORKFLOW_TIMEOUT_S) {
					throw new Error(
						`'step_timeout' for workflow binding '${bindingName}' in ${configFile} exceeds maximum of ${MAX_WORKFLOW_TIMEOUT_S} seconds (60 minutes)`,
					);
				}
				if (value.timeout !== undefined && value.step_timeout > value.timeout) {
					throw new Error(
						`'step_timeout' for workflow binding '${bindingName}' in ${configFile} cannot exceed its 'timeout' of ${value.timeout} seconds`,
					);
				}
			}
			if (value.retries !== undefined) {
				if (
					typeof value.retries !== "number" ||
					!Number.isInteger(value.retries) ||
					value.retries < 0
				) {
					throw new Error(
						`'retries' for workflow binding '${bindingName}' in ${configFile} must be a non-negative integer`,
					);
				}
			}
		} else {
			throw new Error(
				`Workflow binding '${bindingName}' in ${configFile} must be a string or object with 'name'`,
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

	if (
		config.project !== undefined &&
		(typeof config.project !== "string" || config.project.trim() === "")
	) {
		throw new Error(
			`Invalid 'project' in ${configFile}. It must be a non-empty project ID.`,
		);
	}

	// Validate that build command is provided for static kind
	if (requireBuildForStatic && config.kind === "static" && !config.build) {
		throw new Error(
			`Build command is required when kind is 'static' in ${configFile}`,
		);
	}

	if (config.extends !== undefined && typeof config.extends !== "string") {
		throw new Error(`'extends' in ${configFile} must be a string`);
	}

	// Validate build command type
	if (config.build !== undefined && typeof config.build !== "string") {
		throw new Error(`'build' in ${configFile} must be a string`);
	}

	// Validate path fields
	validatedConfig.out = validateRelativePath(config.out, "out", configFile);
	validatedConfig.base = validateRelativePath(config.base, "base", configFile);
	validatedConfig.main = validateRelativePath(config.main, "main", configFile);

	if (config.migrations !== undefined) {
		if (typeof config.migrations !== "string" || config.migrations === "") {
			throw new Error(
				`'migrations' in ${configFile} must be a non-empty string`,
			);
		}
		if (isAbsolute(config.migrations)) {
			throw new Error(
				`'migrations' in ${configFile} must be a relative path, not absolute`,
			);
		}
		validatedConfig.migrations = config.migrations.replace(/\/+$/, "");
	}

	if ("env" in (config as Record<string, unknown>)) {
		throw new Error(
			`'env' in ${configFile} is no longer supported. ` +
				`Environment variables no longer need to be declared: every variable set in your project settings ` +
				`is available as \`env.vars.*\`, and a local \`.env\` file is used during development. ` +
				`Remove this field. See https://docs.meetploy.com/platform/env-vars.`,
		);
	}

	// Validate binding configurations
	validateBindings(config.db, "db", configFile);
	validateBindings(config.queue, "queue", configFile);
	validateBindings(config.cache, "cache", configFile);
	validateBindings(config.state, "state", configFile);
	validateFileStorageBindings(config.fs, configFile);
	validateBindings(config.sandbox, "sandbox", configFile);
	validateServiceBindings(config.service, configFile);
	validateWorkflowBindings(config.workflow, configFile);
	validateCronBindings(config.cron, configFile);
	validateBindings(config.timer, "timer", configFile);

	// Validate boolean fields
	if (config.ai !== undefined && typeof config.ai !== "boolean") {
		throw new Error(`'ai' in ${configFile} must be a boolean`);
	}

	if (config.agentSDK !== undefined && typeof config.agentSDK !== "boolean") {
		throw new Error(`'agentSDK' in ${configFile} must be a boolean`);
	}

	if (
		config.agentRules !== undefined &&
		typeof config.agentRules !== "boolean"
	) {
		throw new Error(`'agentRules' in ${configFile} must be a boolean`);
	}

	if (
		config.skew_protection !== undefined &&
		typeof config.skew_protection !== "boolean"
	) {
		throw new Error(`'skew_protection' in ${configFile} must be a boolean`);
	}

	validateNextJsConfig(config.nextjs, configFile);
	validateDeployConfig(config.deploy, configFile);

	if ("monorepo" in (config as Record<string, unknown>)) {
		throw new Error(
			`'monorepo' in ${configFile} is no longer supported. ` +
				`Ploy auto-detects monorepos from the presence of multiple ploy.yaml files. ` +
				`Remove this field. See https://docs.meetploy.com/platform/configuration#monorepos.`,
		);
	}

	if (config.name !== undefined) {
		if (typeof config.name !== "string") {
			throw new Error(`'name' in ${configFile} must be a string`);
		}
		if (!PROJECT_NAME_REGEX.test(config.name)) {
			throw new Error(
				`Invalid project name '${config.name}' in ${configFile}. ` +
					`Project names must contain only lowercase letters, digits, and hyphens (e.g., 'api', 'web-app').`,
			);
		}
	}

	if (config.dev !== undefined) {
		if (
			typeof config.dev !== "object" ||
			config.dev === null ||
			Array.isArray(config.dev)
		) {
			throw new Error(`'dev' in ${configFile} must be an object`);
		}
		if (config.dev.port !== undefined) {
			if (
				typeof config.dev.port !== "number" ||
				!Number.isInteger(config.dev.port) ||
				config.dev.port < 1 ||
				config.dev.port > 65535
			) {
				throw new Error(
					`'dev.port' in ${configFile} must be an integer between 1 and 65535`,
				);
			}
		}
		if (config.dev.host !== undefined && typeof config.dev.host !== "string") {
			throw new Error(`'dev.host' in ${configFile} must be a string`);
		}
	}

	// Validate log_level
	if (config.log_level !== undefined) {
		const validLevels: PloyLogLevel[] = [
			"trace",
			"debug",
			"info",
			"warn",
			"error",
		];
		if (!validLevels.includes(config.log_level)) {
			throw new Error(
				`Invalid log_level '${String(config.log_level)}' in ${configFile}. Must be one of: ${validLevels.join(", ")}`,
			);
		}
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

	if (config.assets !== undefined) {
		if (
			typeof config.assets !== "object" ||
			config.assets === null ||
			Array.isArray(config.assets)
		) {
			throw new Error(`'assets' in ${configFile} must be an object`);
		}

		if (config.assets.binding !== undefined) {
			if (typeof config.assets.binding !== "string") {
				throw new Error(`'assets.binding' in ${configFile} must be a string`);
			}

			if (!BINDING_NAME_REGEX.test(config.assets.binding)) {
				throw new Error(
					`Invalid asset binding name '${config.assets.binding}' in ${configFile}. Binding names must be uppercase with underscores (e.g., ASSETS)`,
				);
			}

			validateReservedBindingName(config.assets.binding, "asset", configFile);
		}

		if (
			config.assets.not_found_handling !== undefined &&
			config.assets.not_found_handling !== "none" &&
			config.assets.not_found_handling !== "404-page" &&
			config.assets.not_found_handling !== "single-page-application"
		) {
			throw new Error(
				`Invalid assets.not_found_handling '${String(config.assets.not_found_handling)}' in ${configFile}. Must be one of: none, 404-page, single-page-application`,
			);
		}

		if (config.assets.run_worker_first !== undefined) {
			if (typeof config.assets.run_worker_first === "boolean") {
				// Valid.
			} else if (Array.isArray(config.assets.run_worker_first)) {
				for (const pattern of config.assets.run_worker_first) {
					if (typeof pattern !== "string") {
						throw new Error(
							`'assets.run_worker_first' in ${configFile} must contain only strings when provided as an array`,
						);
					}
				}
			} else {
				throw new Error(
					`'assets.run_worker_first' in ${configFile} must be a boolean or an array of strings`,
				);
			}
		}

		if (config.assets.directory !== undefined) {
			validatedConfig.assets = {
				...config.assets,
				directory: validateRelativePath(
					config.assets.directory,
					"assets.directory",
					configFile,
				),
			};
		}
	}

	// Validate auth configuration
	if (config.auth !== undefined) {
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

	for (const key of ["allow_signups", "require_email_verification"] as const) {
		if (
			config.auth?.[key] !== undefined &&
			typeof config.auth[key] !== "boolean"
		) {
			throw new Error(`'auth.${key}' in ${configFile} must be true or false`);
		}
	}

	const linkSignIn = config.auth?.verification_link_sign_in;
	if (
		linkSignIn !== undefined &&
		!AUTH_VERIFICATION_LINK_SIGN_IN_MODES.includes(linkSignIn)
	) {
		throw new Error(
			`'auth.verification_link_sign_in' in ${configFile} must be one of: ${AUTH_VERIFICATION_LINK_SIGN_IN_MODES.join(", ")}`,
		);
	}

	validateEmailConfig(config.email, configFile);

	return validatedConfig;
}

function validateEmailConfig(
	email: PloyEmailConfig | undefined,
	configFile: string,
): void {
	if (email === undefined) {
		return;
	}
	if (typeof email !== "object" || email === null || Array.isArray(email)) {
		throw new Error(`'email' in ${configFile} must be an object`);
	}

	if (email.binding !== undefined) {
		if (
			typeof email.binding !== "string" ||
			!BINDING_NAME_REGEX.test(email.binding)
		) {
			throw new Error(
				`Invalid email binding name '${String(email.binding)}' in ${configFile}. ` +
					`Binding names must be uppercase with underscores (e.g., EMAIL)`,
			);
		}
		validateReservedBindingName(email.binding, "email", configFile);
	}

	if (email.allowed_from !== undefined) {
		if (!Array.isArray(email.allowed_from)) {
			throw new Error(
				`'email.allowed_from' in ${configFile} must be a list of addresses or '*@domain' patterns`,
			);
		}
		for (const pattern of email.allowed_from) {
			if (normalizeEmailPattern(pattern) === null) {
				throw new Error(
					`Invalid sender pattern '${String(pattern)}' in email.allowed_from in ${configFile}. ` +
						`Use an address (support@acme.com) or a whole domain (*@acme.com).`,
				);
			}
		}
	}

	if (email.inbox !== undefined && typeof email.inbox !== "boolean") {
		throw new Error(`'email.inbox' in ${configFile} must be true or false`);
	}

	if (email.receive !== undefined) {
		if (!Array.isArray(email.receive)) {
			throw new Error(
				`'email.receive' in ${configFile} must be a list of addresses or '*@domain' patterns`,
			);
		}
		for (const pattern of email.receive) {
			if (normalizeEmailPattern(pattern) === null) {
				throw new Error(
					`Invalid receive pattern '${String(pattern)}' in email.receive in ${configFile}. ` +
						`Use an address (support@acme.ploy.email) or a whole domain (*@in.acme.com).`,
				);
			}
		}
	}

	if (email.from !== undefined) {
		const from =
			typeof email.from === "string" ? parseMailbox(email.from) : null;
		if (!from) {
			throw new Error(
				`Invalid 'email.from' '${String(email.from)}' in ${configFile}. ` +
					`Use an address like hello@acme.com or Acme <hello@acme.com>.`,
			);
		}
		if (
			email.allowed_from?.length &&
			!isSenderAllowed(
				{
					defaultFrom: null,
					allowedFrom: email.allowed_from,
					receive: email.receive ?? [],
				},
				from.address,
			)
		) {
			throw new Error(
				`'email.from' ${from.address} in ${configFile} is not covered by email.allowed_from`,
			);
		}
	}

	if ((email.from !== undefined || email.allowed_from) && !email.binding) {
		throw new Error(
			`'email.binding' is required in ${configFile} when email.from or email.allowed_from is set`,
		);
	}
	if (email.compose !== undefined) {
		validateEmailCompose(email.compose, email);
	}
}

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
		return await readFileAsync(path, "utf-8");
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

function localConfigFile(projectDir: string, configPath?: string): string {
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

/**
 * Reads and parses ploy.yaml from a directory asynchronously, resolving
 * `extends`.
 * @param projectDir The directory containing ploy.yaml
 * @param configPath Optional custom config file name (default: "ploy.yaml")
 * @returns The parsed config or null if file doesn't exist
 */
export async function readPloyConfig(
	projectDir: string,
	configPath?: string,
): Promise<PloyConfig | null> {
	const loaded = await readLocalPloyConfigFile(projectDir, configPath);
	return loaded?.config ?? null;
}

/**
 * Reads and parses ploy.yaml from a directory synchronously, resolving
 * `extends`.
 * @param projectDir The directory containing ploy.yaml
 * @param configPath Optional custom config file name (default: "ploy.yaml")
 * @returns The parsed config
 * @throws Error if the file doesn't exist
 */
export function readPloyConfigSync(
	projectDir: string,
	configPath?: string,
): PloyConfig {
	const loaded = readLocalPloyConfigFileSync(projectDir, configPath);
	if (!loaded) {
		throw new Error(
			`Config file not found or empty: ${localConfigFile(projectDir, configPath)}`,
		);
	}
	return loaded.config;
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
	const configFile = configPath ?? "ploy.yaml";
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
	const configFile = configPath ?? "ploy.yaml";
	const config = readPloyConfigSync(projectDir, configPath);
	return validatePloyConfig(config, configFile, validationOptions);
}

/**
 * Checks if a PloyConfig has any bindings configured.
 */
export function hasBindings(config: PloyConfig): boolean {
	return !!(
		config.db ??
		config.queue ??
		config.cache ??
		config.state ??
		config.fs ??
		config.sandbox ??
		config.workflow ??
		config.cron ??
		config.timer ??
		config.ai ??
		config.agentSDK ??
		config.auth ??
		config.email
	);
}

/**
 * Resolves Agent SDK bindings by expanding `agentSDK: true` into the
 * individual bindings required by `@meetploy/agent-sdk`.
 *
 * When `agentSDK` is true the following defaults are injected (unless
 * the user has already provided them):
 *   - ai: true
 *   - state.PLOY_AGENT_STATE = "ploy_agent_state"
 *   - fs.PLOY_AGENT_FILES = "ploy_agent_files"
 *   - workflow.PLOY_AGENT_WORKFLOW = "ploy_agent_run"
 *   - timer.PLOY_AGENT_SCHEDULER = "ploy_agent_scheduler"
 *
 * Returns a **new** config object — the original is not mutated.
 */
export function resolveAgentSDKBindings(config: PloyConfig): PloyConfig {
	if (!config.agentSDK) {
		return config;
	}

	const resolved = { ...config };

	// ai is always required for the agent SDK
	resolved.ai = true;

	// state: PLOY_AGENT_STATE = ploy_agent_state
	resolved.state = { PLOY_AGENT_STATE: "ploy_agent_state", ...config.state };

	// fs: PLOY_AGENT_FILES = ploy_agent_files
	resolved.fs = { PLOY_AGENT_FILES: "ploy_agent_files", ...config.fs };

	// workflow: PLOY_AGENT_WORKFLOW = ploy_agent_run
	resolved.workflow = {
		PLOY_AGENT_WORKFLOW: "ploy_agent_run" as WorkflowBindingValue,
		...config.workflow,
	};

	// timer: PLOY_AGENT_SCHEDULER = ploy_agent_scheduler
	resolved.timer = {
		PLOY_AGENT_SCHEDULER: "ploy_agent_scheduler",
		...config.timer,
	};

	return resolved;
}

/**
 * Parses a .env file and returns a map of key-value pairs.
 * Supports basic KEY=value format, quoted values, and comments.
 */
export function parseDotEnv(content: string): Record<string, string> {
	const result: Record<string, string> = {};
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) {
			continue;
		}
		const eqIndex = trimmed.indexOf("=");
		if (eqIndex === -1) {
			continue;
		}
		const key = trimmed.slice(0, eqIndex).trim();
		let value = trimmed.slice(eqIndex + 1).trim();
		// Strip surrounding quotes
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		result[key] = value;
	}
	return result;
}

/**
 * Loads a .env file from the given directory.
 * Returns an empty record if the file doesn't exist.
 */
export function loadDotEnvSync(projectDir: string): Record<string, string> {
	const envPath = join(projectDir, ".env");
	if (!existsSync(envPath)) {
		return {};
	}
	const content = readFileSync(envPath, "utf-8");
	return parseDotEnv(content);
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
/**
 * Validates service binding names and their target projects.
 */
function validateServiceBindings(
	bindings: Record<string, ServiceBindingValue> | undefined,
	configFile: string,
): void {
	if (bindings === undefined) {
		return;
	}

	for (const [bindingName, value] of Object.entries(bindings)) {
		if (!BINDING_NAME_REGEX.test(bindingName)) {
			throw new Error(
				`Invalid service binding name '${bindingName}' in ${configFile}. ` +
					`Binding names must be uppercase with underscores (e.g., API, BILLING_API)`,
			);
		}
		validateReservedBindingName(bindingName, "service", configFile);

		if (
			typeof value !== "string" &&
			(typeof value !== "object" || value === null || Array.isArray(value))
		) {
			throw new Error(
				`Service binding '${bindingName}' in ${configFile} must be a target project name ` +
					`or an object with a 'project' field`,
			);
		}

		const projectName = getServiceProject(value);
		if (typeof projectName !== "string" || projectName === "") {
			throw new Error(
				`Service binding '${bindingName}' in ${configFile} must name a target project`,
			);
		}

		if (!PROJECT_NAME_REGEX.test(projectName)) {
			throw new Error(
				`Invalid target project '${projectName}' for service binding '${bindingName}' in ${configFile}. ` +
					`Project names must contain only lowercase letters, digits, and hyphens (e.g., 'api', 'web-app').`,
			);
		}

		const branch = getServiceBranch(value);
		if (branch !== undefined && (typeof branch !== "string" || branch === "")) {
			throw new Error(
				`'branch' for service binding '${bindingName}' in ${configFile} must be a non-empty string`,
			);
		}
	}
}
export interface PloyNextJsConfig {
	/**
	 * `static`: read-only build-time prerenders. `isr`: a writable incremental
	 * cache with time-based and on-demand revalidation. Disabled unless
	 * explicitly selected.
	 */
	cache?: "disabled" | "static" | "isr";
}
function validateNextJsConfig(
	config: PloyConfig["nextjs"],
	configFile: string,
): void {
	if (config === undefined) {
		return;
	}
	if (typeof config !== "object" || config === null || Array.isArray(config)) {
		throw new Error(`'nextjs' in ${configFile} must be a mapping`);
	}
	for (const key of Object.keys(config)) {
		if (key !== "cache") {
			throw new Error(
				`Unknown nextjs field '${key}' in ${configFile}. Supported field: cache`,
			);
		}
	}
	if (
		config.cache !== undefined &&
		config.cache !== "disabled" &&
		config.cache !== "static" &&
		config.cache !== "isr"
	) {
		throw new Error(
			`'nextjs.cache' in ${configFile} must be 'disabled' or 'static' (read-only prerenders, no ISR), or 'isr' (incremental static regeneration)`,
		);
	}
}
