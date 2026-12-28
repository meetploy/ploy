import { SANDBOX_MACHINE_TYPES } from "./sandbox-policy.js";

/**
 * Runtime injected as env.<binding> for sandbox namespace bindings. The binding
 * is a namespace handle exposing `.get(id)`, which returns a client for that
 * specific sandbox: `env.Sandbox.get("agent-1").exec(...)`. Shared verbatim by
 * the emulator (virtual module) and the production handler (workerd module) so
 * the behavior is identical regardless of how the worker is bundled.
 */
export const SANDBOX_RUNTIME_CODE = `
const __ploySandboxMachineTypes = Object.freeze(${JSON.stringify(SANDBOX_MACHINE_TYPES)});

// A launch option is reported only once the platform knows that the sandbox
// provider applies it ("known", from the service's /capabilities).
function __ploySandboxCapabilities(known) {
	return Object.freeze({
		readOnlyInspection: true,
		...(known?.launchTtlSeconds === true ? { launchTtlSeconds: true } : {}),
		...(known?.launchMachineType === true ? { launchMachineType: true } : {}),
	});
}

function __ploySandboxLaunch(options) {
	const ttlSeconds = options?.ttlSeconds;
	const machineType = options?.machineType;
	if (ttlSeconds !== undefined && (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1)) {
		throw new TypeError("Sandbox ttlSeconds must be a positive integer");
	}
	if (machineType !== undefined && !__ploySandboxMachineTypes.includes(machineType)) {
		throw new TypeError("Sandbox machineType must be one of: " + __ploySandboxMachineTypes.join(", "));
	}
	if (ttlSeconds === undefined && machineType === undefined) {
		return undefined;
	}
	return Object.freeze({
		...(ttlSeconds === undefined ? {} : { ttlSeconds: ttlSeconds }),
		...(machineType === undefined ? {} : { machineType: machineType }),
	});
}

function __ploySandboxEndpoint(serviceUrl, id, action) {
	const base = serviceUrl.endsWith("/") ? serviceUrl : serviceUrl + "/";
	return base + "v1/sandboxes/" + encodeURIComponent(id) + "/" + action;
}

// The service names some failures with a code. It becomes a field of the error,
// as text alone would have to be parsed.
function __ploySandboxFailure(message, text) {
	const error = new Error(message);
	let code;
	try {
		code = JSON.parse(text)?.code;
	} catch {
		// Not an answer of the service, such as a gateway's error page.
	}
	return typeof code === "string" ? Object.assign(error, { code: code }) : error;
}

async function __ploySandboxCall(service, serviceUrl, id, action, body, scope, token) {
	const headers = { "Content-Type": "application/json" };
	if (token) {
		headers["Authorization"] = "Bearer " + token;
	}
	const response = await service.fetch(__ploySandboxEndpoint(serviceUrl, id, action), {
		method: "POST",
		headers: headers,
		body: JSON.stringify({ scope: scope, ...body }),
	});
	if (!response.ok) {
		const text = await response.text();
		throw __ploySandboxFailure(
			"Sandbox " + action + " failed (status " + String(response.status) + "): " + (text || "no body"),
			text,
		);
	}
	return response;
}

// Asks about the provider, not about one sandbox, so there is no id. The time
// limit covers the whole question; the service has a shorter one for the provider.
async function __ploySandboxCanStart(service, serviceUrl, scope, token) {
	const headers = { "Content-Type": "application/json" };
	if (token) {
		headers["Authorization"] = "Bearer " + token;
	}
	const base = serviceUrl.endsWith("/") ? serviceUrl : serviceUrl + "/";
	const signal = AbortSignal.timeout(1750);
	try {
		const response = await service.fetch(base + "v1/sandboxes/can-start", {
			method: "POST",
			headers: headers,
			body: JSON.stringify({ scope: scope }),
			signal: signal,
		});
		if (response.ok) {
			return await response.json();
		}
		const text = await response.text();
		const error = new Error(
			"Sandbox can-start failed (status " + String(response.status) + "): " + (text || "no body"),
		);
		// Only a service without this route answers 404.
		throw response.status === 404 ? Object.assign(error, { code: "unsupported" }) : error;
	} catch (error) {
		if (signal.aborted) {
			throw Object.assign(new Error("Sandbox can-start failed: no answer within 1750 ms"), { code: "timeout" });
		}
		throw error;
	}
}

// A question about one sandbox that changes nothing. The time limit covers the
// whole question; the service has a shorter one if it asks the provider.
async function __ploySandboxAsk(service, serviceUrl, id, action, scope, token) {
	const headers = { "Content-Type": "application/json" };
	if (token) {
		headers["Authorization"] = "Bearer " + token;
	}
	const signal = AbortSignal.timeout(5000);
	try {
		const response = await service.fetch(__ploySandboxEndpoint(serviceUrl, id, action), {
			method: "POST",
			headers: headers,
			body: JSON.stringify({ scope: scope }),
			signal: signal,
		});
		if (response.ok) {
			return await response.json();
		}
		const text = await response.text();
		const error = new Error(
			"Sandbox " + action + " failed (status " + String(response.status) + "): " + (text || "no body"),
		);
		// Only a service without this route answers 404.
		throw response.status === 404 ? Object.assign(error, { code: "unsupported" }) : error;
	} catch (error) {
		if (signal.aborted) {
			throw Object.assign(new Error("Sandbox " + action + " failed: no answer within 5000 ms"), { code: "timeout" });
		}
		throw error;
	}
}

// Stops the run that inspect() named. Once the request is out, only a clear
// answer says what became of it; everything else is "unclear", not an error. The
// status alone decides, so an answer whose text hangs cannot blur a clear no.
async function __ploySandboxStop(service, serviceUrl, id, run, scope, token) {
	const headers = { "Content-Type": "application/json" };
	if (token) {
		headers["Authorization"] = "Bearer " + token;
	}
	let status;
	try {
		// A path of its own: an older service answers 404 here and stops nothing.
		const response = await service.fetch(__ploySandboxEndpoint(serviceUrl, id, "stop-run"), {
			method: "POST",
			headers: headers,
			body: JSON.stringify({ scope: scope, run: run }),
			signal: AbortSignal.timeout(30000),
		});
		status = response.status;
		if (response.ok) {
			return await response.json();
		}
	} catch {
		return { outcome: "unclear" };
	}
	if (status >= 500) {
		return { outcome: "unclear" };
	}
	const error = new Error("Sandbox stop failed (status " + String(status) + ")");
	throw status === 404 ? Object.assign(error, { code: "unsupported" }) : error;
}

function __ploySandboxMethods(service, serviceUrl, id, scope, token, sessionId, launch) {
	const withSession = (body) => (sessionId ? { ...body, sessionId: sessionId } : body);
	// Every action that may launch or resume the sandbox (each route that reaches
	// ensureRunning) carries the launch options of get(id, options).
	const withLaunch = (body) => (launch ? { ...body, launch: launch } : body);
	const launching = (body) => withSession(withLaunch(body));
	return {
		async exec(command, options) {
			const r = await __ploySandboxCall(service, serviceUrl, id, "exec", launching({ command: command, options: options }), scope, token);
			return await r.json();
		},
		async execStream(command, options) {
			const r = await __ploySandboxCall(service, serviceUrl, id, "exec-stream", launching({ command: command, options: options }), scope, token);
			if (!r.body) {
				throw new Error("Sandbox exec-stream response body was empty");
			}
			return r.body;
		},
		async writeFile(path, content) {
			await __ploySandboxCall(service, serviceUrl, id, "files/write", launching({ path: path, content: content }), scope, token);
		},
		async readFile(path) {
			const r = await __ploySandboxCall(service, serviceUrl, id, "files/read", launching({ path: path }), scope, token);
			return await r.json();
		},
		async deleteFile(path) {
			await __ploySandboxCall(service, serviceUrl, id, "files/delete", launching({ path: path }), scope, token);
		},
		async mkdir(path, options) {
			await __ploySandboxCall(service, serviceUrl, id, "files/mkdir", launching({ path: path, recursive: options && options.recursive }), scope, token);
		},
		async listFiles(path) {
			const r = await __ploySandboxCall(service, serviceUrl, id, "files/list", launching({ path: path }), scope, token);
			const data = await r.json();
			return data.entries;
		},
		async gitCheckout(repoUrl, options) {
			await __ploySandboxCall(service, serviceUrl, id, "git-checkout", launching({ repoUrl: repoUrl, options: options }), scope, token);
		},
		async setEnvVars(vars) {
			await __ploySandboxCall(service, serviceUrl, id, "env", launching({ vars: vars }), scope, token);
		},
		async startProcess(command, options) {
			const r = await __ploySandboxCall(service, serviceUrl, id, "processes/start", launching({ command: command, options: options }), scope, token);
			return await r.json();
		},
		async listProcesses() {
			const r = await __ploySandboxCall(service, serviceUrl, id, "processes/list", withLaunch({}), scope, token);
			const data = await r.json();
			return data.processes;
		},
		async getProcess(processId) {
			const r = await __ploySandboxCall(service, serviceUrl, id, "processes/get", withLaunch({ processId: processId }), scope, token);
			const data = await r.json();
			return data.process;
		},
		async getProcessLogs(processId) {
			const r = await __ploySandboxCall(service, serviceUrl, id, "processes/logs", withLaunch({ processId: processId }), scope, token);
			return await r.json();
		},
		async streamProcessLogs(processId) {
			const r = await __ploySandboxCall(service, serviceUrl, id, "processes/logs-stream", withLaunch({ processId: processId }), scope, token);
			if (!r.body) {
				throw new Error("Sandbox process log stream body was empty");
			}
			return r.body;
		},
		async killProcess(processId) {
			await __ploySandboxCall(service, serviceUrl, id, "processes/kill", withLaunch({ processId: processId }), scope, token);
		},
	};
}


export function initializeSandbox(bindingName, serviceOrUrl, serviceUrlOrScope, scopeOrToken, maybeToken) {
	const hasServiceBinding = typeof serviceOrUrl !== "string";
	const service = hasServiceBinding
		? serviceOrUrl
		: { fetch: (url, init) => fetch(url, init) };
	const serviceUrl = hasServiceBinding ? serviceUrlOrScope : serviceOrUrl;
	const scopeBase = hasServiceBinding ? scopeOrToken : serviceUrlOrScope;
	const token = hasServiceBinding ? maybeToken : scopeOrToken;
	// Read on every access: the platform may learn it after this binding was made.
	const capabilities = () => __ploySandboxCapabilities(scopeBase?.capabilities);
	return {
		get capabilities() { return capabilities(); },
		async canStart() {
			return await __ploySandboxCanStart(service, serviceUrl, {
				organizationId: scopeBase.organizationId,
				projectId: scopeBase.projectId,
				deploymentId: scopeBase.deploymentId,
				bindingName: bindingName,
				externalId: "",
			}, token);
		},
		get(id, options) {
			// Sent whatever the capabilities say: the service applies the TTL and the
			// size or refuses the call, so neither is dropped silently.
			const launch = __ploySandboxLaunch(options);
			const scope = {
				organizationId: scopeBase.organizationId,
				projectId: scopeBase.projectId,
				deploymentId: scopeBase.deploymentId,
				bindingName: bindingName,
				externalId: id,
			};
			return {
				id: id,
				get capabilities() { return capabilities(); },
				async inspect(options) {
					const r = await __ploySandboxCall(service, serviceUrl, id, "inspect", {
						processId: options?.processId,
						markerPath: options?.markerPath,
						run: options?.run,
					}, scope, token);
					return await r.json();
				},
				async resourceRecord() {
					return await __ploySandboxAsk(service, serviceUrl, id, "resource-record", scope, token);
				},
				async deletionState() {
					return await __ploySandboxAsk(service, serviceUrl, id, "deletion-state", scope, token);
				},
				async stop(options) {
					const run = options && options.run;
					if (typeof run !== "string" || run === "") {
						throw new TypeError("Sandbox stop needs the run that inspect({ run: true }) returned");
					}
					return await __ploySandboxStop(service, serviceUrl, id, run, scope, token);
				},
				...__ploySandboxMethods(service, serviceUrl, id, scope, token, undefined, launch),
				async createSession(options) {
					const r = await __ploySandboxCall(service, serviceUrl, id, "sessions", launch ? { options: options, launch: launch } : { options: options }, scope, token);
					const data = await r.json();
					return {
						sessionId: data.sessionId,
						...__ploySandboxMethods(service, serviceUrl, id, scope, token, data.sessionId, launch),
					};
				},
				async destroy() {
					await __ploySandboxCall(service, serviceUrl, id, "destroy", {}, scope, token);
				},
			};
		},
	};
}
`;
