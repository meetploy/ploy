import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { build, type BuildOptions, type Plugin } from "esbuild";

import { ALARM_RUNTIME_CODE } from "@/runtime/alarm-runtime.js";
import { CACHE_RUNTIME_CODE } from "@/runtime/cache-runtime.js";
import { DB_RUNTIME_CODE } from "@/runtime/db-runtime.js";
import { FS_RUNTIME_CODE } from "@/runtime/fs-runtime.js";
import { QUEUE_RUNTIME_CODE } from "@/runtime/queue-runtime.js";
import { STATE_RUNTIME_CODE } from "@/runtime/state-runtime.js";
import { WORKFLOW_RUNTIME_CODE } from "@/runtime/workflow-runtime.js";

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
		for (const [bindingName, workflowName] of Object.entries(config.workflow)) {
			bindings.push(
				`  ${bindingName}: initializeWorkflow("${workflowName}", "${mockServiceUrl}"),`,
			);
		}
	}

	if (config.alarm) {
		imports.push('import { initializeAlarm } from "__ploy_alarm_runtime__";');
		for (const [bindingName, alarmName] of Object.entries(config.alarm)) {
			bindings.push(
				`  ${bindingName}: initializeAlarm("${alarmName}", "${mockServiceUrl}"),`,
			);
		}
	}

	imports.push('import userWorker from "__ploy_user_worker__";');

	const workflowHandlerCode = config.workflow
		? `
  // Handle workflow execution requests
  if (request.headers.get("X-Ploy-Workflow-Execution") === "true") {
    const workflowName = request.headers.get("X-Ploy-Workflow-Name");
    const executionId = request.headers.get("X-Ploy-Execution-Id");

    if (workflowName && executionId && userWorker.workflows && userWorker.workflows[workflowName]) {
      const input = await request.json();
      try {
        await executeWorkflow(
          executionId,
          userWorker.workflows[workflowName],
          input,
          injectedEnv,
          "${mockServiceUrl}"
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

	const alarmHandlerCode = config.alarm
		? `
  // Handle alarm fire delivery
  if (request.headers.get("X-Ploy-Alarm-Fire") === "true") {
    const alarmId = request.headers.get("X-Ploy-Alarm-Id");
    const alarmName = request.headers.get("X-Ploy-Alarm-Name");
    const alarmTime = request.headers.get("X-Ploy-Alarm-Time");
    if (alarmId && userWorker.alarm) {
      const body = await request.json().catch(() => ({}));
      try {
        await userWorker.alarm({
          id: alarmId,
          scheduledTime: parseInt(alarmTime || "0", 10),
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

	return `${imports.join("\n")}

const ployBindings = {
${bindings.join("\n")}
};

export default {
  async fetch(request, env, ctx) {
    const injectedEnv = { ...env, ...ployBindings };${envVarsCode}
    ${cronHandlerCode}
    ${alarmHandlerCode}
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

function createRuntimePlugin(_config: PloyConfig): Plugin {
	return {
		name: "ploy-runtime",
		setup(build) {
			// Resolve runtime modules to virtual namespace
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

			build.onResolve({ filter: /^__ploy_alarm_runtime__$/ }, () => ({
				path: "__ploy_alarm_runtime__",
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
					contents: WORKFLOW_RUNTIME_CODE,
					loader: "ts",
				}),
			);

			build.onLoad(
				{ filter: /^__ploy_alarm_runtime__$/, namespace: "ploy-runtime" },
				() => ({
					contents: ALARM_RUNTIME_CODE,
					loader: "ts",
				}),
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
		plugins: [createRuntimePlugin(config)],
		absWorkingDir: projectDir,
		logLevel: "warning",
	};

	await build(buildOptions);

	return bundlePath;
}
