import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { build, type BuildOptions, type Plugin } from "esbuild";

import {
	getWorkflowName,
	getWorkflowRetries,
	DEFAULT_RETRIES,
	type PloyConfig,
} from "@/config/ploy-config.js";
import { CACHE_RUNTIME_CODE } from "@/runtime/cache-runtime.js";
import { DB_RUNTIME_CODE } from "@/runtime/db-runtime.js";
import { FS_RUNTIME_CODE } from "@/runtime/fs-runtime.js";
import { QUEUE_RUNTIME_CODE } from "@/runtime/queue-runtime.js";
import { STATE_RUNTIME_CODE } from "@/runtime/state-runtime.js";
import { TIMER_RUNTIME_CODE } from "@/runtime/timer-runtime.js";
import { WORKFLOW_BINDING_CODE } from "@/runtime/workflow-runtime.js";

/**
 * Locate the compiled workflow-executor.js on disk.
 *
 * When running from the emulator's own dist, it's at ../runtime/ relative
 * to this file. When the CLI bundles the emulator via tsup, import.meta.url
 * points to the CLI's dist — so we walk up the directory tree looking for
 * a node_modules/@meetploy/emulator installation.
 */
function findWorkflowExecutorPath(): string {
	const __filename = fileURLToPath(import.meta.url);
	const __dirname = dirname(__filename);

	// Try 1: relative to this file (works when running from emulator dist)
	const relativePath = join(__dirname, "..", "runtime", "workflow-executor.js");
	if (existsSync(relativePath)) {
		return relativePath;
	}

	// Try 2: walk up looking for node_modules/@meetploy/emulator (works when
	// this code is bundled into another package like the CLI)
	let dir = __dirname;
	while (dir !== dirname(dir)) {
		const candidate = join(
			dir,
			"node_modules",
			"@meetploy",
			"emulator",
			"dist",
			"runtime",
			"workflow-executor.js",
		);
		if (existsSync(candidate)) {
			return candidate;
		}
		dir = dirname(dir);
	}

	throw new Error(
		"Could not find workflow-executor.js — ensure @meetploy/emulator is built",
	);
}

/**
 * Build the full workflow runtime code for esbuild injection.
 *
 * Combines the binding factory (initializeWorkflow — string template) with
 * the step execution logic (createStepContext, executeWorkflow — read from
 * the compiled workflow-executor.js so there is a single source of truth).
 */
function buildWorkflowRuntimeCode(): string {
	const executorCode = readFileSync(findWorkflowExecutorPath(), "utf-8");
	// Strip import lines — the compiled JS only has `import type` remnants
	// which are erased but may leave empty import statements
	const strippedExecutor = executorCode.replace(/^import\s.*;\s*$/gm, "");
	return WORKFLOW_BINDING_CODE + "\n" + strippedExecutor;
}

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

function generateWrapperCode(
	config: PloyConfig,
	mockServiceUrl: string,
	envVars?: Record<string, string>,
): string {
	const imports: string[] = [];
	const bindings: string[] = [];

	if (config.db) {
		imports.push('import { initializeDB } from "__ploy_db_runtime__";');
		for (const [bindingName, dbName] of Object.entries(config.db)) {
			bindings.push(
				`  ${bindingName}: initializeDB("${dbName}", "${mockServiceUrl}/db"),`,
			);
		}
	}

	if (config.queue) {
		imports.push('import { initializeQueue } from "__ploy_queue_runtime__";');
		for (const [bindingName, queueName] of Object.entries(config.queue)) {
			bindings.push(
				`  ${bindingName}: initializeQueue("${queueName}", "${mockServiceUrl}"),`,
			);
		}
	}

	if (config.cache) {
		imports.push('import { initializeCache } from "__ploy_cache_runtime__";');
		for (const [bindingName, cacheName] of Object.entries(config.cache)) {
			bindings.push(
				`  ${bindingName}: initializeCache("${cacheName}", "${mockServiceUrl}"),`,
			);
		}
	}

	if (config.state) {
		imports.push('import { initializeState } from "__ploy_state_runtime__";');
		for (const [bindingName, stateName] of Object.entries(config.state)) {
			bindings.push(
				`  ${bindingName}: initializeState("${stateName}", "${mockServiceUrl}"),`,
			);
		}
	}

	if (config.fs) {
		imports.push(
			'import { initializeFileStorage } from "__ploy_fs_runtime__";',
		);
		for (const [bindingName, fsName] of Object.entries(config.fs)) {
			bindings.push(
				`  ${bindingName}: initializeFileStorage("${fsName}", "${mockServiceUrl}"),`,
			);
		}
	}

	if (config.workflow) {
		imports.push(
			'import { initializeWorkflow, createStepContext, executeWorkflow } from "__ploy_workflow_runtime__";',
		);
		for (const [bindingName, value] of Object.entries(config.workflow)) {
			const workflowName = getWorkflowName(value);
			bindings.push(
				`  ${bindingName}: initializeWorkflow("${workflowName}", "${mockServiceUrl}"),`,
			);
		}
	}

	if (config.timer) {
		imports.push('import { initializeTimer } from "__ploy_timer_runtime__";');
		for (const [bindingName, timerName] of Object.entries(config.timer)) {
			bindings.push(
				`  ${bindingName}: initializeTimer("${timerName}", "${mockServiceUrl}"),`,
			);
		}
	}

	imports.push('import userWorker from "__ploy_user_worker__";');

	// Build workflow retries lookup map
	let workflowRetriesMap = "{}";
	if (config.workflow) {
		const retriesEntries: string[] = [];
		for (const [, value] of Object.entries(config.workflow)) {
			const workflowName = getWorkflowName(value);
			const retries = getWorkflowRetries(value);
			if (retries !== undefined) {
				retriesEntries.push(`"${workflowName}": ${retries}`);
			}
		}
		workflowRetriesMap = `{${retriesEntries.join(", ")}}`;
	}

	const workflowHandlerCode = config.workflow
		? `
  // Handle workflow execution requests
  if (request.headers.get("X-Ploy-Workflow-Execution") === "true") {
    const workflowName = request.headers.get("X-Ploy-Workflow-Name");
    const executionId = request.headers.get("X-Ploy-Execution-Id");

    if (workflowName && executionId && userWorker.workflows && userWorker.workflows[workflowName]) {
      const input = await request.json();
      const __workflowRetries = ${workflowRetriesMap};
      const defaultRetries = __workflowRetries[workflowName] ?? ${DEFAULT_RETRIES};
      const workflowEntry = userWorker.workflows[workflowName];
      const workflowFn = workflowEntry?.handler;
      const onErrorFn = typeof workflowEntry?.onError === "function" ? workflowEntry.onError : undefined;
      if (typeof workflowFn !== "function") {
        return new Response(JSON.stringify({ success: false, error: "Invalid workflow definition for: " + workflowName + ". Expected { handler: Function, onError?: Function }." }), {
          status: 400,
          headers: { "Content-Type": "application/json" }
        });
      }
      try {
        await executeWorkflow(
          executionId,
          workflowFn,
          input,
          injectedEnv,
          "${mockServiceUrl}",
          defaultRetries,
          onErrorFn
        );
        return new Response(JSON.stringify({ success: true }), {
          headers: { "Content-Type": "application/json" }
        });
      } catch (error) {
        return new Response(JSON.stringify({ success: false, error: String(error) }), {
          status: 500,
          headers: { "Content-Type": "application/json" }
        });
      }
    }
  }`
		: "";

	const cronHandlerCode = config.cron
		? `
  // Handle cron trigger delivery
  if (request.headers.get("X-Ploy-Cron-Trigger") === "true") {
    const cronExpression = request.headers.get("X-Ploy-Cron-Expression");
    const scheduledTime = parseInt(request.headers.get("X-Ploy-Cron-Scheduled-Time") || String(Date.now()), 10);

    if (cronExpression && userWorker.scheduled) {
      let noRetryFlag = false;
      const event = {
        cron: cronExpression,
        scheduledTime,
        noRetry() { noRetryFlag = true; }
      };
      try {
        await userWorker.scheduled(event, injectedEnv, ctx);
        return new Response(JSON.stringify({ success: true, noRetry: noRetryFlag }), {
          headers: { "Content-Type": "application/json" }
        });
      } catch (error) {
        return new Response(JSON.stringify({ success: false, error: String(error) }), {
          status: 500,
          headers: { "Content-Type": "application/json" }
        });
      }
    }

    return new Response(JSON.stringify({ success: false, error: "No scheduled handler defined" }), {
      status: 404,
      headers: { "Content-Type": "application/json" }
    });
  }`
		: "";

	const timerHandlerCode = config.timer
		? `
  // Handle timer fire delivery
  if (request.headers.get("X-Ploy-Timer-Fire") === "true") {
    const timerId = request.headers.get("X-Ploy-Timer-Id");
    const timerName = request.headers.get("X-Ploy-Timer-Name");
    const timerTime = request.headers.get("X-Ploy-Timer-Time");
    if (timerId && userWorker.timer) {
      const body = await request.json().catch(() => ({}));
      try {
        await userWorker.timer({
          id: timerId,
          scheduledTime: parseInt(timerTime || "0", 10),
          payload: body.payload,
          intervalMs: body.intervalMs
        }, injectedEnv, ctx);
        return new Response(JSON.stringify({ success: true }), {
          headers: { "Content-Type": "application/json" }
        });
      } catch (error) {
        return new Response(JSON.stringify({ success: false, error: String(error) }), {
          status: 500,
          headers: { "Content-Type": "application/json" }
        });
      }
    }
  }`
		: "";

	const queueHandlerCode = config.queue
		? `
  // Handle queue message delivery
  if (request.headers.get("X-Ploy-Queue-Delivery") === "true") {
    const queueName = request.headers.get("X-Ploy-Queue-Name");
    const messageId = request.headers.get("X-Ploy-Message-Id");
    const deliveryId = request.headers.get("X-Ploy-Delivery-Id");
    const attempt = parseInt(request.headers.get("X-Ploy-Message-Attempt") || "1", 10);

    if (queueName && messageId && userWorker.message) {
      const payload = await request.json();
      try {
        await userWorker.message({
          id: messageId,
          queueName,
          payload,
          attempt,
          timestamp: Date.now()
        }, injectedEnv, ctx);
        return new Response(JSON.stringify({ success: true }), {
          headers: { "Content-Type": "application/json" }
        });
      } catch (error) {
        return new Response(JSON.stringify({ success: false, error: String(error) }), {
          status: 500,
          headers: { "Content-Type": "application/json" }
        });
      }
    }
  }`
		: "";

	// Generate env.vars object from resolved env vars
	const envVarsEntries =
		envVars && Object.keys(envVars).length > 0
			? Object.entries(envVars)
					.map(
						([key, value]) =>
							`    ${JSON.stringify(key)}: ${JSON.stringify(value)}`,
					)
					.join(",\n")
			: "";
	const envVarsCode = envVarsEntries
		? `\n    injectedEnv.vars = {\n${envVarsEntries}\n    };`
		: "";

	// Import env-inject module before user code so that module-scope
	// process.env.* reads see the injected values. ESM evaluates imports
	// depth-first, so importing env-inject before the user module
	// guarantees it runs first.
	const envInjectImport = envVarsEntries ? 'import "__ploy_env_inject__";' : "";

	// Split imports: runtime imports first, then env inject, then user worker import last
	const runtimeImports = imports.filter(
		(i) => !i.includes("__ploy_user_worker__"),
	);
	const userImport = 'import userWorker from "__ploy_user_worker__";';

	return `${runtimeImports.join("\n")}
${envInjectImport}
${userImport}

const ployBindings = {
${bindings.join("\n")}
};

export default {
  async fetch(request, env, ctx) {
    const injectedEnv = { ...env, ...ployBindings };${envVarsCode}
    ${cronHandlerCode}
    ${timerHandlerCode}
    ${workflowHandlerCode}
    ${queueHandlerCode}

    if (userWorker.fetch) {
      return userWorker.fetch(request, injectedEnv, ctx);
    }

    return new Response("Worker has no fetch handler", { status: 500 });
  },

  async scheduled(event, env, ctx) {
    if (userWorker.scheduled) {
      const injectedEnv = { ...env, ...ployBindings };${envVarsCode}
      return userWorker.scheduled(event, injectedEnv, ctx);
    }
  }
};
`;
}

function createRuntimePlugin(
	_config: PloyConfig,
	envVars?: Record<string, string>,
): Plugin {
	return {
		name: "ploy-runtime",
		setup(build) {
			// Resolve runtime modules to virtual namespace
			build.onResolve({ filter: /^__ploy_env_inject__$/ }, () => ({
				path: "__ploy_env_inject__",
				namespace: "ploy-runtime",
				sideEffects: true,
			}));

			build.onResolve({ filter: /^__ploy_db_runtime__$/ }, () => ({
				path: "__ploy_db_runtime__",
				namespace: "ploy-runtime",
			}));

			build.onResolve({ filter: /^__ploy_queue_runtime__$/ }, () => ({
				path: "__ploy_queue_runtime__",
				namespace: "ploy-runtime",
			}));

			build.onResolve({ filter: /^__ploy_cache_runtime__$/ }, () => ({
				path: "__ploy_cache_runtime__",
				namespace: "ploy-runtime",
			}));

			build.onResolve({ filter: /^__ploy_state_runtime__$/ }, () => ({
				path: "__ploy_state_runtime__",
				namespace: "ploy-runtime",
			}));

			build.onResolve({ filter: /^__ploy_fs_runtime__$/ }, () => ({
				path: "__ploy_fs_runtime__",
				namespace: "ploy-runtime",
			}));

			build.onResolve({ filter: /^__ploy_workflow_runtime__$/ }, () => ({
				path: "__ploy_workflow_runtime__",
				namespace: "ploy-runtime",
			}));

			build.onResolve({ filter: /^__ploy_timer_runtime__$/ }, () => ({
				path: "__ploy_timer_runtime__",
				namespace: "ploy-runtime",
			}));

			// Load runtime code from strings
			build.onLoad(
				{ filter: /^__ploy_db_runtime__$/, namespace: "ploy-runtime" },
				() => ({
					contents: DB_RUNTIME_CODE,
					loader: "ts",
				}),
			);

			build.onLoad(
				{ filter: /^__ploy_queue_runtime__$/, namespace: "ploy-runtime" },
				() => ({
					contents: QUEUE_RUNTIME_CODE,
					loader: "ts",
				}),
			);

			build.onLoad(
				{ filter: /^__ploy_cache_runtime__$/, namespace: "ploy-runtime" },
				() => ({
					contents: CACHE_RUNTIME_CODE,
					loader: "ts",
				}),
			);

			build.onLoad(
				{ filter: /^__ploy_state_runtime__$/, namespace: "ploy-runtime" },
				() => ({
					contents: STATE_RUNTIME_CODE,
					loader: "ts",
				}),
			);

			build.onLoad(
				{ filter: /^__ploy_fs_runtime__$/, namespace: "ploy-runtime" },
				() => ({
					contents: FS_RUNTIME_CODE,
					loader: "ts",
				}),
			);

			build.onLoad(
				{ filter: /^__ploy_workflow_runtime__$/, namespace: "ploy-runtime" },
				() => ({
					contents: buildWorkflowRuntimeCode(),
					loader: "js",
				}),
			);

			build.onLoad(
				{ filter: /^__ploy_timer_runtime__$/, namespace: "ploy-runtime" },
				() => ({
					contents: TIMER_RUNTIME_CODE,
					loader: "ts",
				}),
			);

			// Load env-inject module that sets process.env before user code
			build.onLoad(
				{ filter: /^__ploy_env_inject__$/, namespace: "ploy-runtime" },
				() => {
					const entries = Object.entries(envVars ?? {});
					if (entries.length === 0) {
						return { contents: "", loader: "js" };
					}
					const code = `if (typeof process !== "undefined" && process.env) {\n${entries
						.map(
							([key, value]) =>
								`  process.env[${JSON.stringify(key)}] = ${JSON.stringify(value)};`,
						)
						.join("\n")}\n}`;
					return { contents: code, loader: "js" };
				},
			);
		},
	};
}

export async function bundleWorker(options: BundlerOptions): Promise<string> {
	const { projectDir, tempDir, entryPoint, config, mockServiceUrl, envVars } =
		options;

	const wrapperCode = generateWrapperCode(config, mockServiceUrl, envVars);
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
			__ploy_user_worker__: entryPoint,
		},
		plugins: [createRuntimePlugin(config, envVars)],
		absWorkingDir: projectDir,
		logLevel: "warning",
	};

	await build(buildOptions);

	return bundlePath;
}
