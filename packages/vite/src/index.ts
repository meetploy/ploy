import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { transform } from "esbuild";

import {
	generateEnvInjectCode,
	generateWorkerWrapperCode,
	getCompatibilityDate,
	getCompatibilityFlags,
	hasBindings,
	inferCloudflareViteMain,
	loadDotEnvSync,
	PLOY_ENV_INJECT_SPECIFIER,
	PLOY_RUNTIME_MODULES,
	PLOY_USER_WORKER_SPECIFIER,
	readPloyConfigSync,
	resolveAgentSDKBindings,
	resolveEnvVars,
	validatePloyConfig,
	type PloyConfig,
} from "@meetploy/tools/cli";
import {
	cloudflare,
	type PluginConfig,
	type WorkerConfig,
} from "@meetploy/vite-plugin";

import type { Plugin } from "vite";

export interface PloyPluginOptions extends PluginConfig {
	/**
	 * Path to `ploy.yaml` relative to the project root. Defaults to `ploy.yaml`.
	 */
	ployConfig?: string;
}

/** Directory inside the project where generated dev artifacts are written. */
const PLOY_DEV_DIR = ".ploy";
const WRAPPER_FILENAME = "vite-worker-entry.mjs";

const RUNTIME_PREFIX = "\0ploy-runtime:";

function collectAiEnvVars(): Record<string, string> {
	const envVars: Record<string, string> = {};
	if (process.env.PLOY_AI_URL) {
		envVars.PLOY_AI_URL = process.env.PLOY_AI_URL;
	}
	if (process.env.PLOY_AI_TOKEN) {
		envVars.PLOY_AI_TOKEN = process.env.PLOY_AI_TOKEN;
	}
	return envVars;
}

/**
 * Resolves the env vars exposed to the worker as `env.vars.*`. Mirrors the
 * standalone emulator: user-defined vars from `ploy.yaml` (`config.env`,
 * resolved against `.env` and `process.env`) merged with the internal AI vars.
 * Keeping this in sync means `env.vars.*` behaves identically in the Cloudflare
 * Vite dev path, the standalone emulator, and production — env vars are never
 * exposed as bare `env.*`.
 */
function collectEnvVars(
	projectDir: string,
	config: PloyConfig,
): Record<string, string> {
	const userVars = config.env
		? resolveEnvVars(config.env, loadDotEnvSync(projectDir), process.env)
		: {};
	return { ...userVars, ...collectAiEnvVars() };
}

function resolveUserEntry(projectDir: string, config: PloyConfig): string {
	const main = config.main ?? inferCloudflareViteMain(projectDir);
	if (!main) {
		throw new Error(
			"Could not resolve a worker entry for the Ploy Vite integration. " +
				"Add a worker/index.ts or set `main` in ploy.yaml.",
		);
	}
	// Bare package specifiers (e.g. @tanstack/react-start/server-entry) are left
	// for Vite to resolve; relative paths are made absolute.
	if (main.startsWith(".") || main.startsWith("/")) {
		return resolve(projectDir, main);
	}
	return main;
}

/**
 * Ploy Vite plugin. Runs Cloudflare Vite apps from `ploy.yaml`, injecting Ploy
 * bindings (`DB`, `queue`, `workflow`, `state`, `fs`, `ai`, ...) into the worker
 * so they are served by the local Ploy dev environment over
 * `PLOY_MOCK_SERVER_URL` — the same model used for standalone workers — instead
 * of the underlying toolchain's local stores.
 */
// The return type is intentionally `any[]`. Consumer projects pin different
// Vite versions (6.x and 8.x across this workspace alone), and Vite's `Plugin`
// type is not structurally compatible across versions. Returning `any[]` lets
// `ploy()` be spread into any project's `plugins` array regardless of which
// Vite version it resolves.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function ploy(options: PloyPluginOptions = {}): any[] {
	const { ployConfig: ployConfigPath, ...pluginConfig } = options;
	const projectDir = process.cwd();

	const rawConfig = readPloyConfigSync(projectDir, ployConfigPath);
	validatePloyConfig(rawConfig, ployConfigPath ?? "ploy.yaml");
	const config = resolveAgentSDKBindings(rawConfig);

	// Apply the same compatibility settings the Ploy CLI writes into its
	// synthesized wrangler config (see `getWranglerConfigFromPloy`). Without this
	// the underlying toolchain defaults to an empty flag list when running `vite`
	// directly, so the platform baseline `nodejs_compat_v2` — which Node built-ins
	// like `node:async_hooks` rely on — would be missing. Keeping it here makes
	// `ploy.yaml` the single source of truth for compatibility across both the
	// `ploy` CLI and plain `vite` dev paths.
	const compatibilityDate = getCompatibilityDate(config);
	const compatibilityFlags = getCompatibilityFlags(config);

	// The underlying plugin merges a `config` customizer's result onto the base
	// worker config with `defu`, which CONCATENATES arrays. The base already
	// carries `compatibility_flags` (from the wrangler config the Ploy CLI
	// synthesizes from `ploy.yaml`, or the plugin's defaults when running `vite`
	// directly), so returning the full list here would duplicate flags and crash
	// workerd ("Compatibility flag specified multiple times"). Contribute only the
	// flags missing from the base; the concatenation then yields the deduped set.
	const compatOverride = (
		workerConfig: WorkerConfig,
	): Partial<WorkerConfig> => {
		const existing = workerConfig.compatibility_flags ?? [];
		const missing = compatibilityFlags.filter(
			(flag) => !existing.includes(flag),
		);
		return {
			compatibility_date: compatibilityDate,
			...(missing.length > 0 ? { compatibility_flags: missing } : {}),
		};
	};

	// Merges the resolved compatibility settings with any worker config the caller
	// passed via `ploy({ config })`. Caller values win.
	const resolveUserWorkerConfig = (
		workerConfig: WorkerConfig,
	): Partial<WorkerConfig> => {
		const userConfig =
			typeof pluginConfig.config === "function"
				? pluginConfig.config(workerConfig)
				: pluginConfig.config;
		return {
			...compatOverride(workerConfig),
			...(userConfig ?? {}),
		};
	};

	// When there are no Ploy bindings to inject, there is nothing to wrap — defer
	// to the underlying plugin, still applying `ploy.yaml` compatibility settings.
	if (!hasBindings(config)) {
		return cloudflare({
			...pluginConfig,
			config: (workerConfig) => resolveUserWorkerConfig(workerConfig),
		});
	}

	const wrapperPath = join(projectDir, PLOY_DEV_DIR, WRAPPER_FILENAME);
	const userEntry = resolveUserEntry(projectDir, config);
	const envVars = collectEnvVars(projectDir, config);

	// Whether the current run is a dev server (serve) vs a production build.
	// Injection only applies in dev; builds produce the real worker for deploy,
	// where bindings and migrations are handled by the Ploy platform.
	let isServe = false;

	const injectionPlugin: Plugin = {
		name: "ploy:worker-injection",
		enforce: "pre",
		// Runs before the underlying plugin's `config` hook (which validates and
		// resolves the worker `main`). Write the wrapper here so it exists by the
		// time `main` points at it.
		config(_userConfig, env) {
			isServe = env.command === "serve";
			if (!isServe) {
				return;
			}
			const mockServiceUrl =
				process.env.PLOY_MOCK_SERVER_URL ??
				process.env.PLOY_DASHBOARD_URL ??
				"";
			const wrapperCode = generateWorkerWrapperCode(
				config,
				mockServiceUrl,
				envVars,
			);
			mkdirSync(join(projectDir, PLOY_DEV_DIR), { recursive: true });
			writeFileSync(wrapperPath, wrapperCode);
		},
		resolveId(id) {
			if (!isServe) {
				return null;
			}
			if (id === PLOY_USER_WORKER_SPECIFIER) {
				return userEntry;
			}
			if (id === PLOY_ENV_INJECT_SPECIFIER) {
				return RUNTIME_PREFIX + PLOY_ENV_INJECT_SPECIFIER;
			}
			if (Object.prototype.hasOwnProperty.call(PLOY_RUNTIME_MODULES, id)) {
				return RUNTIME_PREFIX + id;
			}
			return null;
		},
		async load(id) {
			if (!isServe || !id.startsWith(RUNTIME_PREFIX)) {
				return null;
			}
			const specifier = id.slice(RUNTIME_PREFIX.length);
			if (specifier === PLOY_ENV_INJECT_SPECIFIER) {
				return generateEnvInjectCode(envVars);
			}
			const code = PLOY_RUNTIME_MODULES[specifier];
			if (!code) {
				return null;
			}
			// Runtime code is authored in TypeScript; strip types so it can run in
			// the worker environment.
			const result = await transform(code, {
				loader: "ts",
				format: "esm",
			});
			return result.code;
		},
	};

	const wrappedPluginConfig: PluginConfig = {
		...pluginConfig,
		// Point the worker entry at the generated wrapper (dev only) and drop the
		// D1 bindings so the underlying runtime does not provision a local
		// database we never use — `env.DB` is provided by the injected runtime.
		// Compatibility settings from `ploy.yaml` are applied in both modes.
		config: (workerConfig) => {
			if (!isServe) {
				return resolveUserWorkerConfig(workerConfig);
			}
			return {
				...compatOverride(workerConfig),
				main: wrapperPath,
				d1_databases: [],
			};
		},
	};

	return [injectionPlugin, ...cloudflare(wrappedPluginConfig)];
}

export default ploy;
