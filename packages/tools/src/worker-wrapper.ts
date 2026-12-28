import {
	AI_RUNTIME_CODE,
	AUTH_HOOK_HEADER,
	CACHE_RUNTIME_CODE,
	DB_RUNTIME_CODE,
	EMAIL_RUNTIME_CODE,
	FS_RUNTIME_CODE,
	QUEUE_RUNTIME_CODE,
	queueMessageFailureBody,
	runAuthHook,
	SANDBOX_RUNTIME_CODE,
	SERVICE_RUNTIME_CODE,
	STATE_RUNTIME_CODE,
	TIMER_RUNTIME_CODE,
	WORKFLOW_RUNTIME_CODE,
	WORKFLOW_SUSPENDABLE_HEADER,
} from "@meetploy/shared";

import {
	DEFAULT_RETRIES,
	getFileStorageName,
	getServiceProject,
	getWorkflowName,
	getWorkflowRetries,
	type PloyConfig,
} from "./ploy-config.js";

/**
 * Virtual module specifier the wrapper imports the user's worker entry from.
 * The host (esbuild for the emulator, Vite for the Vite integration) resolves
 * it to the real entry point.
 */
export const PLOY_USER_WORKER_SPECIFIER = "__ploy_user_worker__";

/**
 * Virtual module specifier for the side-effecting env-injection module that
 * sets `process.env.*` before the user worker module is evaluated.
 */
export const PLOY_ENV_INJECT_SPECIFIER = "__ploy_env_inject__";

/**
 * Map of virtual module specifier -> runtime code (TypeScript source) for each
 * Ploy binding runtime. The host resolves these specifiers and serves the
 * corresponding source so the generated wrapper can import the initializers.
 *
 * Shared by every worker host (emulator, Vite dev) so the injected runtime is
 * identical regardless of how the worker is bundled.
 */
export const PLOY_RUNTIME_MODULES: Record<string, string> = {
	__ploy_db_runtime__: DB_RUNTIME_CODE,
	__ploy_queue_runtime__: QUEUE_RUNTIME_CODE,
	__ploy_cache_runtime__: CACHE_RUNTIME_CODE,
	__ploy_state_runtime__: STATE_RUNTIME_CODE,
	__ploy_fs_runtime__: FS_RUNTIME_CODE,
	__ploy_workflow_runtime__: WORKFLOW_RUNTIME_CODE,
	__ploy_timer_runtime__: TIMER_RUNTIME_CODE,
	__ploy_ai_runtime__: AI_RUNTIME_CODE,
	__ploy_sandbox_runtime__: SANDBOX_RUNTIME_CODE,
	__ploy_service_runtime__: SERVICE_RUNTIME_CODE,
	__ploy_email_runtime__: EMAIL_RUNTIME_CODE,
};

/**
 * Generates the body of the env-injection module: assigns the resolved env
 * vars onto `process.env` so module-scope reads in the user worker see them.
 * Returns an empty string when there are no env vars to inject.
 */
export function generateEnvInjectCode(
	envVars?: Record<string, string>,
): string {
	const entries = Object.entries(envVars ?? {});
	if (entries.length === 0) {
		return "";
	}
	return `if (typeof process !== "undefined" && process.env) {\n${entries
		.map(
			([key, value]) =>
				`  process.env[${JSON.stringify(key)}] = ${JSON.stringify(value)};`,
		)
		.join("\n")}\n}`;
}

const DEV_AUTH_CODE = `function createDevAuth(authUrl, appOrigin) {
  async function me(token) {
    return fetch(authUrl + "/me", { headers: { Authorization: "Bearer " + token } });
  }
  async function post(path, body, origin) {
    const response = await fetch(authUrl + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Ploy-Auth-Transport": "binding",
        ...(origin ? { "X-Ploy-Public-Origin": origin } : {}),
      },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.message || data.error || "Auth request failed");
      error.status = response.status;
      error.code = data.code;
      throw error;
    }
    return data;
  }
  async function postEmail(path, body, options) {
    return await post(path, { ...body, redirect: options?.redirect, clientIp: options?.ip }, appOrigin || new URL(authUrl).origin);
  }
  return {
    async signup(email, password, metadata, options) {
      const body = { email, password, metadata };
      if (!options) return await post("/signup", body);
      return await postEmail("/signup", { ...body, transport: options.transport }, options);
    },
    async signin(email, password, options) {
      return await post("/signin", { email, password, transport: options?.transport, clientIp: options?.ip });
    },
    async requestEmailCode(email, options) {
      await postEmail("/email-code", { email, metadata: options?.metadata }, options);
    },
    async verifyEmailCode(email, code, options) {
      return await post("/email-code/verify", { email, code, transport: "token", clientIp: options?.ip });
    },
    async requestPasswordReset(email, options) {
      await postEmail("/password/forgot", { email }, options);
    },
    async resetPassword(token, password, options) {
      await post("/password/reset", { token, password, clientIp: options?.ip });
    },
    async getUser(token) {
      const response = await me(token);
      return response.ok ? (await response.json()).user : null;
    },
    async verifyToken(token) {
      return (await me(token)).ok;
    },
    async getProviderToken(token, provider) {
      const response = await fetch(authUrl + "/provider-token/" + encodeURIComponent(provider), {
        headers: { Authorization: "Bearer " + token },
      });
      if (response.ok) {
        return await response.json();
      }
      if (response.status === 401 || response.status === 404 || response.status === 409) {
        return null;
      }
      throw new Error("Provider token request failed: " + response.status);
    },
    async getSignInMethods(userIds) {
      const response = await fetch(authUrl + "/users/sign-in-methods", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userIds }),
      });
      if (!response.ok) {
        throw new Error("Sign-in methods request failed: " + response.status);
      }
      return (await response.json()).users;
    },
    async signInWithIdToken(input, options) {
      const { provider, ...body } = input ?? {};
      return await post("/oauth/" + encodeURIComponent(provider) + "/id-token", { ...body, clientIp: options?.ip });
    },
    async refreshSession(refreshToken, options) {
      return (await post("/token", { grant_type: "refresh_token", refresh_token: refreshToken, clientIp: options?.ip })).session;
    },
    async revokeSession(token) {
      await post("/token/revoke", { token });
    },
    async issueSession(userId, options) {
      return await post("/sessions", { userId, clientIp: options?.ip });
    },
    async deleteUser(userId, options) {
      const data = await post("/users/delete", { userId, revokeProviderTokens: options?.revokeProviderTokens === true });
      return { revokedProviders: data.revokedProviders };
    },
  };
}`;

/**
 * Generates the wrapper module source that injects Ploy bindings into a user
 * worker. The wrapper imports the binding runtimes and the user worker from
 * virtual specifiers, builds `ployBindings` that talk to the mock/dev service
 * over HTTP, and re-exports a `fetch`/`scheduled` handler that merges the
 * bindings into `env` and delegates to the user worker. It also handles
 * delivery of queue/workflow/cron/timer events via `X-Ploy-*` headers.
 */
export function generateWorkerWrapperCode(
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
		for (const [bindingName, value] of Object.entries(config.fs)) {
			const endpoint = JSON.stringify(
				`${mockServiceUrl}/fs/${encodeURIComponent(getFileStorageName(value))}/`,
			);
			bindings.push(
				`  ${bindingName}: initializeFileStorage({ fetch: (url, init) => fetch(url, init) }, ${endpoint}),`,
			);
		}
	}

	if (config.workflow) {
		imports.push(
			'import { initializeWorkflow, executeWorkflow, isWorkflowSuspended } from "__ploy_workflow_runtime__";',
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

	if (config.ai && envVars?.PLOY_AI_URL && envVars?.PLOY_AI_TOKEN) {
		imports.push('import { initializeAI } from "__ploy_ai_runtime__";');
		bindings.push(
			`  AI: initializeAI(${JSON.stringify(envVars.PLOY_AI_URL)}, ${JSON.stringify(envVars.PLOY_AI_TOKEN)}),`,
		);
		bindings.push(`  PLOY_AI_URL: ${JSON.stringify(envVars.PLOY_AI_URL)},`);
		bindings.push(`  PLOY_AI_TOKEN: ${JSON.stringify(envVars.PLOY_AI_TOKEN)},`);
	}

	if (config.sandbox) {
		// env.<binding> is a namespace handle; env.<binding>.get(id) returns a
		// client that fetches the mock server's Docker-backed sandbox endpoint.
		imports.push(
			'import { initializeSandbox } from "__ploy_sandbox_runtime__";',
		);
		const serviceUrl = JSON.stringify(`${mockServiceUrl}/sandbox/`);
		for (const bindingName of Object.keys(config.sandbox)) {
			bindings.push(
				`  ${bindingName}: initializeSandbox(${JSON.stringify(bindingName)}, ${serviceUrl}, { organizationId: "dev", projectId: "dev" }),`,
			);
		}
	}

	// Service bindings have no local counterpart to emulate: point the binding
	// at another running dev server with PLOY_SERVICE_<NAME>_URL, otherwise the
	// binding fails loudly instead of silently reaching the deployed project.
	if (config.service) {
		const hasOverride = Object.keys(config.service).some(
			(bindingName) => !!envVars?.[`PLOY_SERVICE_${bindingName}_URL`],
		);
		if (hasOverride) {
			imports.push(
				'import { initializeService } from "__ploy_service_runtime__";',
			);
		}
		for (const [bindingName, value] of Object.entries(config.service)) {
			const overrideUrl = envVars?.[`PLOY_SERVICE_${bindingName}_URL`];
			if (overrideUrl) {
				bindings.push(
					`  ${bindingName}: initializeService({ fetch: (request) => fetch(request) }, ${JSON.stringify(overrideUrl)}),`,
				);
				continue;
			}
			const message = `Service binding ${bindingName} (project '${getServiceProject(
				value,
			)}') is not available during local development. Start that project with \`ploy dev\` and set PLOY_SERVICE_${bindingName}_URL to its URL.`;
			bindings.push(
				`  ${bindingName}: { fetch: async () => new Response(${JSON.stringify(
					message,
				)}, { status: 503 }) },`,
			);
		}
	}

	// Ploy Auth: PLOY_AUTH resolves sessions through the emulator, and
	// /_ploy/auth/* is proxied to it so the browser talks to the app's own
	// origin, matching production.
	let authProxyCode = "";
	let authBindingCode = "";
	let authHookCode = "";
	if (config.auth && mockServiceUrl) {
		const authUrl = JSON.stringify(`${mockServiceUrl}/auth`);
		bindings.push(`  PLOY_AUTH: createDevAuth(${authUrl}),`);
		// Links in emails point to the origin this request came in on.
		authBindingCode = `
    injectedEnv.PLOY_AUTH = createDevAuth(${authUrl}, new URL(request.url).origin);`;
		authHookCode = `
  // Handle auth hook calls from the emulator's auth service
  if (request.headers.get(${JSON.stringify(AUTH_HOOK_HEADER)})) {
    return await __ployRunAuthHook(userWorker, request, injectedEnv, ctx);
  }`;
		authProxyCode = `
    const ployAuthUrl = new URL(request.url);
    if (ployAuthUrl.pathname.startsWith("/_ploy/auth/")) {
      const headers = new Headers(request.headers);
      headers.set("X-Forwarded-Host", ployAuthUrl.host);
      headers.set("X-Forwarded-Proto", ployAuthUrl.protocol.slice(0, -1));
      headers.set("X-Ploy-Auth-Transport", "browser");
      return fetch(${authUrl} + ployAuthUrl.pathname.slice("/_ploy/auth".length) + ployAuthUrl.search, {
        method: request.method,
        headers,
        body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
        redirect: "manual",
      });
    }`;
	}

	// Ploy Email: the emulator captures every email into the local inbox, and
	// its dashboard delivers test emails to the email() handler.
	let emailHandlerCode = "";
	if (config.email && mockServiceUrl) {
		const emailService = "{ fetch: (url, init) => fetch(url, init) }";
		const emailEndpoint = JSON.stringify(`${mockServiceUrl}/email/`);
		imports.push(
			'import { initializeEmail, createInboundEmail } from "__ploy_email_runtime__";',
		);
		if (config.email.binding) {
			bindings.push(
				`  ${config.email.binding}: initializeEmail(${emailService}, ${emailEndpoint}),`,
			);
		}
		emailHandlerCode = `
  // Handle received email delivery
  if (request.headers.get("X-Ploy-Email-Trigger") === "true") {
    if (typeof userWorker.email !== "function") {
      return new Response(JSON.stringify({ success: false, code: "no_email_handler", error: "No email handler defined" }), {
        status: 501,
        headers: { "Content-Type": "application/json" }
      });
    }
    const inbound = await createInboundEmail(request, ${emailService}, ${emailEndpoint});
    try {
      await userWorker.email(inbound.message, injectedEnv, ctx);
      return new Response(JSON.stringify(inbound.result()), {
        headers: { "Content-Type": "application/json" }
      });
    } catch (error) {
      return new Response(JSON.stringify({ success: false, code: inbound.errorCode(error), error: String(error) }), {
        status: 500,
        headers: { "Content-Type": "application/json" }
      });
    }
  }`;
	}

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
      const onErrorFn = typeof workflowEntry?.onError === "function"
        ? workflowEntry.onError
        : undefined;
      if (typeof workflowFn !== "function") {
        return new Response(JSON.stringify({ success: false, error: "Invalid workflow definition for: " + workflowName + ". Expected { handler: Function, onError?: Function }." }), {
          status: 400,
          headers: { "Content-Type": "application/json" }
        });
      }
      try {
        const output = await executeWorkflow(
          executionId,
          workflowFn,
          input,
          injectedEnv,
          "${mockServiceUrl}",
          defaultRetries,
          onErrorFn,
          { suspendable: request.headers.get("${WORKFLOW_SUSPENDABLE_HEADER}") === "true" }
        );
        if (isWorkflowSuspended(output)) {
          return new Response(JSON.stringify({ success: true, suspended: true, resumeAt: output.resumeAt }), {
            headers: { "Content-Type": "application/json" }
          });
        }
        return new Response(JSON.stringify({ success: true }), {
          headers: { "Content-Type": "application/json" }
        });
      } catch (error) {
          if (error instanceof Error && error.name === "WorkflowAcknowledgementError") {
            return new Response(JSON.stringify({ success: false, acknowledgementPending: true, error: error.message }), {
              status: 202,
              headers: { "Content-Type": "application/json" }
            });
          }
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
      const __ployQueueMessageFailureBody = ${queueMessageFailureBody.toString()};
      try {
        const result = await userWorker.message({
          id: messageId,
          queueName,
          payload,
          attempt,
          timestamp: Date.now()
        }, injectedEnv, ctx);
        const failure = __ployQueueMessageFailureBody(result, false);
        if (failure) {
          return new Response(JSON.stringify(failure), {
            status: 500,
            headers: { "Content-Type": "application/json" }
          });
        }
        return new Response(JSON.stringify({ success: true }), {
          headers: { "Content-Type": "application/json" }
        });
      } catch (error) {
        const failure = __ployQueueMessageFailureBody(error, true);
        return new Response(JSON.stringify(failure || { success: false, error: String(error) }), {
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
	// Env vars are reachable only as `env.vars.*`, never as bare `env.*` — the
	// same shape production serves. Some dev toolchains bind `.env` entries at
	// the top level of `env` as well, so strip those keys back off (unless a Ploy
	// binding owns the name) to keep dev and production identical.
	const envVarsCode = envVarsEntries
		? `\n    injectedEnv.vars = {\n${envVarsEntries}\n    };
    for (const key of Object.keys(injectedEnv.vars)) {
      if (!(key in ployBindings)) {
        delete injectedEnv[key];
      }
    }`
		: "";

	// Import env-inject module before user code so that module-scope
	// process.env.* reads see the injected values. ESM evaluates imports
	// depth-first, so importing env-inject before the user module
	// guarantees it runs first.
	const envInjectImport = envVarsEntries
		? `import "${PLOY_ENV_INJECT_SPECIFIER}";`
		: "";

	const runtimeImports = imports.join("\n");
	const userImport = `import userWorker from "${PLOY_USER_WORKER_SPECIFIER}";`;

	return `${runtimeImports}
${envInjectImport}
${userImport}

${config.auth && mockServiceUrl ? `${DEV_AUTH_CODE}\nvar __ployRunAuthHook = ${runAuthHook.toString()};` : ""}
const ployBindings = {
${bindings.join("\n")}
};

export default {
  async fetch(request, env, ctx) {
    const injectedEnv = { ...env, ...ployBindings };${envVarsCode}${authBindingCode}
    ${cronHandlerCode}
    ${emailHandlerCode}
    ${authHookCode}
    ${timerHandlerCode}
    ${workflowHandlerCode}
    ${queueHandlerCode}${authProxyCode}

    if (userWorker.fetch) {
      // In the emulator, always present a loopback client IP so worker code
      // that reads these headers behaves deterministically during testing.
      const patchedHeaders = new Headers(request.headers);
      patchedHeaders.set("x-real-ip", "127.0.0.1");
      patchedHeaders.set("x-forwarded-for", "127.0.0.1");
      const patchedRequest = new Request(request, { headers: patchedHeaders });
      return userWorker.fetch(patchedRequest, injectedEnv, ctx);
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
