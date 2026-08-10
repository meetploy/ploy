import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { build, type BuildOptions, type Plugin } from "esbuild";

import {
	generateEnvInjectCode,
	generateWorkerWrapperCode,
	PLOY_ENV_INJECT_SPECIFIER,
	PLOY_RUNTIME_MODULES,
	PLOY_USER_WORKER_SPECIFIER,
} from "@meetploy/tools/cli";

import type { PloyConfig } from "@/config/ploy-config.js";

/**
 * Node.js built-in modules that should be marked as external.
 * These are resolved at runtime by workerd when nodejs_compat is enabled.
 */
const NODE_BUILTINS = [
	"assert",
	"async_hooks",
	"buffer",
	"child_process",
	"cluster",
	"console",
	"constants",
	"crypto",
	"dgram",
	"diagnostics_channel",
	"dns",
	"domain",
	"events",
	"fs",
	"http",
	"http2",
	"https",
	"inspector",
	"module",
	"net",
	"os",
	"path",
	"perf_hooks",
	"process",
	"punycode",
	"querystring",
	"readline",
	"repl",
	"stream",
	"string_decoder",
	"sys",
	"timers",
	"tls",
	"trace_events",
	"tty",
	"url",
	"util",
	"v8",
	"vm",
	"worker_threads",
	"zlib",
];

export interface BundlerOptions {
	projectDir: string;
	tempDir: string;
	entryPoint: string;
	config: PloyConfig;
	mockServiceUrl: string;
	envVars?: Record<string, string>;
}

function createRuntimePlugin(envVars?: Record<string, string>): Plugin {
	// Match any of the Ploy runtime virtual specifiers, plus the env-inject one.
	const runtimeSpecifiers = Object.keys(PLOY_RUNTIME_MODULES);
	const allSpecifiers = [...runtimeSpecifiers, PLOY_ENV_INJECT_SPECIFIER];
	const filter = new RegExp(
		`^(${allSpecifiers.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`,
	);

	return {
		name: "ploy-runtime",
		setup(build) {
			build.onResolve({ filter }, (args) => ({
				path: args.path,
				namespace: "ploy-runtime",
				sideEffects: args.path === PLOY_ENV_INJECT_SPECIFIER,
			}));

			build.onLoad({ filter, namespace: "ploy-runtime" }, (args) => {
				if (args.path === PLOY_ENV_INJECT_SPECIFIER) {
					return { contents: generateEnvInjectCode(envVars), loader: "js" };
				}
				return { contents: PLOY_RUNTIME_MODULES[args.path], loader: "ts" };
			});
		},
	};
}

export async function bundleWorker(options: BundlerOptions): Promise<string> {
	const { projectDir, tempDir, entryPoint, config, mockServiceUrl, envVars } =
		options;

	const wrapperCode = generateWorkerWrapperCode(
		config,
		mockServiceUrl,
		envVars,
	);
	const wrapperPath = join(tempDir, "wrapper.ts");
	writeFileSync(wrapperPath, wrapperCode);

	const bundlePath = join(tempDir, "worker.bundle.js");

	const buildOptions: BuildOptions = {
		entryPoints: [wrapperPath],
		bundle: true,
		format: "esm",
		platform: "neutral",
		target: "es2022",
		outfile: bundlePath,
		minify: false,
		sourcemap: false,
		external: [
			// Cloudflare-specific modules
			"cloudflare:*",
			// Node.js built-ins with node: prefix
			"node:*",
			// Node.js built-ins without prefix (for dependencies that import bare names)
			...NODE_BUILTINS,
		],
		alias: {
			[PLOY_USER_WORKER_SPECIFIER]: entryPoint,
		},
		plugins: [createRuntimePlugin(envVars)],
		absWorkingDir: projectDir,
		logLevel: "warning",
	};

	await build(buildOptions);

	return bundlePath;
}
