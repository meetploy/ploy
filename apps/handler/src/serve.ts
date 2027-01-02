import { resolveDeployment } from "@/api.js";
import { getAssetIndex } from "@/asset-index.js";
import { PLOY_CONTEXT_RUNTIME_CODE } from "@/context-runtime.js";
import {
	enforceDeploymentAccess,
	stripAccessIdentity,
	type DeploymentAccessResult,
} from "@/deployment-access.js";
import {
	fsRuntimePath,
	handleAppSignedFileRequest,
	handleFilesOriginRequest,
	handleFsScopedRequest,
	isFilesOriginHost,
} from "@/file-storage.js";
import { handleImageProxy } from "@/image-proxy.js";
import {
	createS3Client,
	assetObjectKey,
	getS3Config,
	hasDotSegment,
	loadBuildManifest,
	loadModulesFromFiles,
	type LoadModulesResult,
	isPrivateNextJsCachePath,
	usesNextjsIsrCache,
	InvalidStaticManifestError,
} from "@/load.js";
import { OldCopies, replacedWorkerDropAfterMs } from "@/old-copies.js";
import {
	handlePreflightRequest,
	PREFLIGHT_ENTRYPOINT,
	resolvePreflightDeployment,
} from "@/preflight.js";
import { serveRawAsset } from "@/raw-asset.js";
import {
	aiScopeCredential,
	type AiTokenScope,
	authRuntimePath,
	brokerRuntimePath,
	databaseRuntimePath,
	emailRuntimePath,
	fetchScopedService,
	runtimeServiceScopes,
	scopeDeploymentRequest,
	serviceInvocationDepth,
	MAX_SERVICE_DEPTH,
	acquireServiceCallSlot,
	SERVICE_CALL_MARKER,
	type DeploymentServiceProps,
	type ServiceCallMarker,
	type ScopedServiceProps,
	type ScopeCredential,
	nextjsCacheRuntimePath,
	nextjsSelfServiceProps,
} from "@/scoped-service.js";
import {
	handleWebAnalyticsRequest,
	injectWebAnalytics,
	prepareWebAnalyticsRequest,
} from "@/web-analytics.js";
import { userWorkerId, workerBindingIdentity } from "@/worker-id.js";

import {
	buildRedirectUrl,
	DB_RUNTIME_CODE_PRODUCTION,
	DB_SERVICE_TIMEOUT_MS,
	EMAIL_RUNTIME_CODE,
	FS_RUNTIME_CODE,
	resolveFsMaxObjectSize,
	getAssetCacheControl,
	LOG_TRUNCATION_SUFFIX,
	MAX_LOG_FIELD_CHARS,
	SANDBOX_RUNTIME_CODE,
	SERVICE_RUNTIME_CODE,
	SERVICE_UNAVAILABLE_RUNTIME_CODE,
	parseCidrList,
	resolveTrustedClientIp,
	UNHANDLED_REJECTION_LOG,
	WEB_ANALYTICS_PREFIX,
	WORKFLOW_DISPATCH_HEADER,
	type WorkerInvocationKind,
	workerInvocationKind,
	AI_DELEGATION_RUNTIME_CODE,
	AUTH_BEFORE_HOOKS,
	AUTH_HOOK_HEADER,
	queueMessageFailureBody,
	runAuthHook,
	NEXTJS_CACHE_FACADE_NAME,
	NEXTJS_CACHE_RUNTIME_CODE,
	createS3RequestClient,
} from "@meetploy/shared";
import {
	REQUEST_ID_HEADER,
	REQUEST_LOGS_HEADER,
	withRequestId,
	withRequestAttribution,
	trustedResponseAttribution,
	type ResponseAttribution,
} from "@meetploy/shared";
import {
	canonicalPeerIp,
	getTrustedClientIpHeader,
	normalizeClientIp,
} from "@meetploy/shared";

import { getAssetContentType, isRawStaticAsset } from "./asset-content-type.js";
import { CACHE_RUNTIME_CODE } from "./cache-runtime-code.js";
import { dependencyFailures } from "./dependency-failures.js";
import { sendDiagnostic, type DiagnosticEnv } from "./diagnostics.js";
import { decideReports, report, withReports } from "./report.js";
import {
	anonymousOutboundRequest,
	rememberProjectHost,
	resolvedRequestLogs,
	serviceCallerHeaders,
	type RequestLogsState,
} from "./request-logs.js";
import {
	createRequestTimer,
	shouldRecordTiming,
	timeWorkerLoad,
	timingSampleRate,
} from "./request-timing.js";
import { SANDBOX_CAPABILITIES_RUNTIME_CODE } from "./sandbox-capabilities-runtime-code.js";
import { applyStaticHeaders } from "./static-rules.js";
import { serveStaticSite } from "./static-site.js";
import {
	parseTenantCpuShareLimit,
	TENANT_HEADER,
	tenantThrottledResponse,
	ThrottledTenants,
} from "./tenant-cpu.js";
import { announceScopedCall, workerUsageKey } from "./worker-usage.js";
import {
	FORMAT_ERROR_JS,
	WORKFLOW_RUNTIME_CODE,
} from "./workflow-runtime-code.js";

import type { RequestTimer } from "./request-timing.js";
import type {
	TimerBinding,
	DatabaseBinding,
	FsBinding,
	QueueBinding,
	CacheBinding,
	ResolvedDeployment,
	SandboxBinding,
	ServiceBinding,
	StateBinding,
	WorkflowBinding,
} from "@/api.js";
import type { AssetReadMode } from "@/asset-index.js";
import type { BuildManifest } from "@/load.js";
import type { DiagnosticEvent, S3Client } from "@meetploy/shared";
import type { S3mini } from "@steebchen/s3mini";

// Queue runtime code bundled as a constant
const QUEUE_RUNTIME_CODE = `
var QUEUE_FETCH_TIMEOUT_MS = 10000;
${SERVICE_UNAVAILABLE_RUNTIME_CODE}

export function initializeQueue(service, endpoint, deploymentHost) {
	return {
		async send(payload, options) {
			const response = await fetchBoundService("broker", service, endpoint + "send", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Ploy-Runtime-Host": deploymentHost,
				},
				body: JSON.stringify({
					payload,
					delaySeconds: options?.delaySeconds,
				}),
			}, QUEUE_FETCH_TIMEOUT_MS);
			if (!response.ok) {
				const errorText = await response.text();
				return { success: false, error: "Queue send failed: " + errorText };
			}
			return await response.json();
		},
		async sendBatch(messages) {
			const response = await fetchBoundService("broker", service, endpoint + "batch-send", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Ploy-Runtime-Host": deploymentHost,
				},
				body: JSON.stringify({
					messages,
				}),
			}, QUEUE_FETCH_TIMEOUT_MS);
			if (!response.ok) {
				const errorText = await response.text();
				return { success: false, error: "Queue batch send failed: " + errorText };
			}
			return await response.json();
		},
	};
}`;

// Auth runtime code - provides auth methods for server-side use
const AUTH_RUNTIME_CODE = `
var AUTH_FETCH_TIMEOUT_MS = ${String(DB_SERVICE_TIMEOUT_MS)};
${SERVICE_UNAVAILABLE_RUNTIME_CODE}

export function initializeAuth(service, endpoint, publicOrigin) {
	async function makeAuthRequest(path, method, body, authToken, origin) {
		const headers = {
			"Content-Type": "application/json",
		};
		if (origin) {
			headers["X-Ploy-Public-Origin"] = origin;
		}
		if (authToken) {
			headers["Authorization"] = "Bearer " + authToken;
		}
		const response = await fetchBoundService("internal", service, endpoint + path.slice(1), {
			method,
			headers,
			body: body ? JSON.stringify(body) : undefined,
		}, AUTH_FETCH_TIMEOUT_MS);
		const data = await response.json();
		if (!response.ok) {
			if (response.headers?.get("X-Ploy-Error-Code") === "timeout") {
				throw createServiceUnavailableError("internal", new Error("the auth database did not respond in time"));
			}
			const error = new Error(data.message || data.error || "Auth request failed");
			error.status = response.status;
			error.code = data.code;
			throw error;
		}
		return data;
	}

	// The links in an email point to the origin the worker is served on. Without
	// one, Ploy Auth sends no email with a link.
	async function makeEmailRequest(path, body, options) {
		return await makeAuthRequest(path, "POST", { ...body, redirect: options?.redirect, clientIp: options?.ip }, undefined, publicOrigin);
	}

	return {
		async signup(email, password, metadata, options) {
			const body = { email, password, metadata };
			// The call without options sends no verification email and must stay so.
			if (!options) return await makeAuthRequest("/signup", "POST", body);
			if (options.transport === "token") body.transport = "token";
			return await makeEmailRequest("/signup", body, options);
		},
		async signin(email, password, options) {
			// Server code signing a visitor in passes the IP of the request it is
			// serving, so credential limits apply per visitor, not per calling worker.
			const body = { email, password };
			if (typeof options?.ip === "string" && options.ip) body.clientIp = options.ip;
			if (options?.transport === "token") body.transport = "token";
			return await makeAuthRequest("/signin", "POST", body);
		},
		async requestEmailCode(email, options) {
			await makeEmailRequest("/email-code", { email, metadata: options?.metadata }, options);
		},
		async verifyEmailCode(email, code, options) {
			return await makeAuthRequest("/email-code/verify", "POST", { email, code, transport: "token", clientIp: options?.ip });
		},
		async requestPasswordReset(email, options) {
			await makeEmailRequest("/password/forgot", { email }, options);
		},
		async resetPassword(token, password, options) {
			await makeAuthRequest("/password/reset", "POST", { token, password, clientIp: options?.ip });
		},
		async signout(sessionToken) {
			return await makeAuthRequest("/signout", "POST", {}, sessionToken);
		},
		async getUser(sessionToken) {
			try {
				const data = await makeAuthRequest("/me", "GET", null, sessionToken);
				return data.user;
			} catch (error) {
				if (error?.status === 401) {
					return null;
				}
				throw error;
			}
		},
		async verifyToken(sessionToken) {
			try {
				await makeAuthRequest("/me", "GET", null, sessionToken);
				return true;
			} catch {
				return false;
			}
		},
		async getProviderToken(sessionToken, provider) {
			try {
				return await makeAuthRequest("/provider-token/" + encodeURIComponent(provider), "GET", null, sessionToken);
			} catch (error) {
				if (error?.status === 401 || error?.status === 404 || error?.status === 409) {
					return null;
				}
				throw error;
			}
		},
		async getSignInMethods(userIds) {
			const data = await makeAuthRequest("/users/sign-in-methods", "POST", { userIds });
			return data.users;
		},
		async signInWithIdToken(input, options) {
			const { provider, ...body } = input ?? {};
			return await makeAuthRequest("/oauth/" + encodeURIComponent(provider) + "/id-token", "POST", { ...body, clientIp: options?.ip });
		},
		async refreshSession(refreshToken, options) {
			const data = await makeAuthRequest("/token", "POST", { grant_type: "refresh_token", refresh_token: refreshToken, clientIp: options?.ip });
			return data.session;
		},
		async revokeSession(token) {
			await makeAuthRequest("/token/revoke", "POST", { token });
		},
		async issueSession(userId, options) {
			return await makeAuthRequest("/sessions", "POST", { userId, clientIp: options?.ip });
		},
		async deleteUser(userId, options) {
			const data = await makeAuthRequest("/users/delete", "POST", { userId, revokeProviderTokens: options?.revokeProviderTokens === true });
			return { revokedProviders: data.revokedProviders };
		},
	};
}
`;

// Retry helper for the state runtime. The cache has a shorter limit of its own
// (cache-runtime-code.ts).
const BROKER_RETRY_CODE = `
var BROKER_FETCH_TIMEOUT_MS = ${String(DB_SERVICE_TIMEOUT_MS)};
${SERVICE_UNAVAILABLE_RUNTIME_CODE}

export async function fetchWithRetry(service, url, options, maxRetries) {
	let lastError;
	for (let attempt = 0; attempt < maxRetries; attempt++) {
		if (attempt > 0) {
			await new Promise(r => setTimeout(r, Math.min(100 * Math.pow(2, attempt - 1), 1000)));
		}
		try {
			var opts = Object.assign({}, options, { signal: AbortSignal.timeout(BROKER_FETCH_TIMEOUT_MS) });
			var response = await service.fetch(url, opts);
			return response;
		} catch (error) {
			lastError = error;
			if (error?.name === "PloyServiceUnavailableError") throw error;
			if (!error?.overloaded) throw createServiceUnavailableError("broker", error);
		}
	}
	if (lastError?.name === "PloyServiceUnavailableError") throw lastError;
	throw createServiceUnavailableError("broker", lastError);
}`;

// State runtime code - Cloudflare KV-compatible durable store via broker.
// Mirrors the documented/emulator API (packages/shared/src/state-runtime.ts):
// get/getWithMetadata/put/set/delete/list/update with metadata, expiration,
// and binary encoding.
const STATE_RUNTIME_CODE = `
import { fetchWithRetry } from "./broker-retry.js";

function getErrorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}

function createStateRequestError(action, endpoint, error) {
	const message = "State " + action + " failed while calling " + endpoint + ": " + getErrorMessage(error);
	if (error instanceof Error) {
		return new Error(message, { cause: error });
	}
	return new Error(message);
}

async function requestState(service, endpoint, action, payload) {
	const url = endpoint + action;
	let response;

	try {
		response = await fetchWithRetry(service, url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		}, 3);
	} catch (error) {
		throw createStateRequestError(action, url, error);
	}

	if (!response.ok) {
		const errorText = await response.text();
		throw new Error("State " + action + " failed (status " + response.status + " " + response.statusText + ") from " + url + ": " + (errorText || "empty response body"));
	}

	return response;
}

function createStreamFromArrayBuffer(buffer) {
	return new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(buffer));
			controller.close();
		},
	});
}

function base64Encode(bytes) {
	let binary = "";
	for (let index = 0; index < bytes.length; index += 0x8000) {
		binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000));
	}
	return btoa(binary);
}

function base64Decode(value) {
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) {
		bytes[index] = binary.charCodeAt(index);
	}
	return bytes;
}

async function encodeStateValue(value) {
	if (typeof value === "string") {
		return { value, encoding: "text" };
	}

	if (value instanceof ArrayBuffer) {
		return { value: base64Encode(new Uint8Array(value)), encoding: "base64" };
	}

	if (ArrayBuffer.isView(value)) {
		return {
			value: base64Encode(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)),
			encoding: "base64",
		};
	}

	const reader = value.getReader();
	const chunks = [];
	let totalLength = 0;

	while (true) {
		const result = await reader.read();
		if (result.done) {
			break;
		}

		const chunk = result.value instanceof Uint8Array ? result.value : new Uint8Array(result.value);
		chunks.push(chunk);
		totalLength += chunk.byteLength;
	}

	const merged = new Uint8Array(totalLength);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}

	return { value: base64Encode(merged), encoding: "base64" };
}

function decodeStateValue(storedValue, encoding, type) {
	if (storedValue === null) {
		return null;
	}

	const bytes = encoding === "base64" ? base64Decode(storedValue) : new TextEncoder().encode(storedValue);

	if (type === "arrayBuffer") {
		return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
	}

	if (type === "stream") {
		return createStreamFromArrayBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
	}

	const text = encoding === "base64" ? new TextDecoder().decode(bytes) : storedValue;
	if (type === "json") {
		return JSON.parse(text);
	}

	return text;
}

function resolveExpiration(options) {
	if (!options) {
		return null;
	}

	if (options.expiration !== undefined && options.expirationTtl !== undefined) {
		throw new Error("KV put failed: specify either expiration or expirationTtl, not both");
	}

	if (options.expiration !== undefined) {
		return options.expiration;
	}

	if (options.expirationTtl !== undefined) {
		return Math.floor(Date.now() / 1000) + options.expirationTtl;
	}

	return null;
}

function resolveGetType(options) {
	if (!options) {
		return "text";
	}

	if (typeof options === "string") {
		return options;
	}

	return options.type ?? "text";
}

export function initializeState(service, endpoint) {
	return {
		async get(keyOrKeys, options) {
			const type = resolveGetType(options);
			if (Array.isArray(keyOrKeys)) {
				const entries = await Promise.all(
					keyOrKeys.map(async (key) => {
						const value = await this.get(key, type);
						return [key, value];
					}),
				);
				return new Map(entries);
			}

			const response = await requestState(service, endpoint, "get", { key: keyOrKeys });
			const result = await response.json();
			return decodeStateValue(result.value ?? null, result.encoding ?? "text", type);
		},

		async getWithMetadata(key, options) {
			const type = resolveGetType(options);
			const response = await requestState(service, endpoint, "get-with-metadata", { key });
			const result = await response.json();
			return {
				value: decodeStateValue(result.value ?? null, result.encoding ?? "text", type),
				metadata: result.metadata ?? null,
			};
		},

		async put(key, value, options) {
			const encoded = await encodeStateValue(value);
			await requestState(service, endpoint, "set", {
				key,
				value: encoded.value,
				encoding: encoded.encoding,
				metadata: options?.metadata ?? null,
				expiration: resolveExpiration(options),
			});
		},

		async set(key, value) {
			await this.put(key, value);
		},

		async delete(key) {
			await requestState(service, endpoint, "delete", { key });
		},

		async list(options) {
			const response = await requestState(service, endpoint, "list", {
				prefix: options?.prefix,
				limit: options?.limit,
				cursor: options?.cursor,
			});
			const result = await response.json();
			return {
				keys: result.keys,
				list_complete: result.list_complete,
				cursor: result.cursor || undefined,
			};
		},

		async update(key, update) {
			await requestState(service, endpoint, "update", { key, update });
		},
	};
}`;

// Timer runtime code - provides set/get/delete via broker
const TIMER_RUNTIME_CODE = `
var TIMER_FETCH_TIMEOUT_MS = 10000;
${SERVICE_UNAVAILABLE_RUNTIME_CODE}

function __parseTimerOptions(options) {
	if (options === undefined || options === null) {
		return { payload: undefined, intervalMs: undefined };
	}
	if (typeof options === "object" && options !== null && ("payload" in options || "intervalMs" in options)) {
		return { payload: options.payload, intervalMs: options.intervalMs };
	}
	return { payload: options, intervalMs: undefined };
}

export function initializeTimer(service, endpoint, deploymentHost) {
	return {
		async set(id, scheduledTime, options) {
			const time = scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
			const { payload, intervalMs } = __parseTimerOptions(options);
			const response = await fetchBoundService("broker", service, endpoint + "set", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Ploy-Runtime-Host": deploymentHost,
				},
				body: JSON.stringify({ id, scheduledTime: time, payload, intervalMs }),
			}, TIMER_FETCH_TIMEOUT_MS);
			if (!response.ok) {
				const errorText = await response.text();
				throw new Error("Timer set failed: " + errorText);
			}
		},
		async get(id) {
			const response = await fetchBoundService("broker", service, endpoint + "get", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ id }),
			}, TIMER_FETCH_TIMEOUT_MS);
			if (!response.ok) {
				const errorText = await response.text();
				throw new Error("Timer get failed: " + errorText);
			}
			const result = await response.json();
			return result.timer ?? null;
		},
		async delete(id) {
			const response = await fetchBoundService("broker", service, endpoint + "delete", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ id }),
			}, TIMER_FETCH_TIMEOUT_MS);
			if (!response.ok) {
				const errorText = await response.text();
				throw new Error("Timer delete failed: " + errorText);
			}
		},
	};
}`;

// Ploy context runtime code - provides AsyncLocalStorage-based context for Next.js apps
const AI_RUNTIME_CODE = `
${AI_DELEGATION_RUNTIME_CODE}
function __ployCreateAiErrorMessage(_status, bodyText, fallback) {
	if (!bodyText) {
		return fallback;
	}

	try {
		const parsed = JSON.parse(bodyText);
		if (typeof parsed?.error === "string") {
			return parsed.error;
		}
		if (typeof parsed?.error?.message === "string") {
			return parsed.error.message;
		}
		if (typeof parsed?.message === "string") {
			return parsed.message;
		}
	} catch {
		// Fall back to the raw text below.
	}

	return bodyText;
}

function __ployNormalizeAiRunBody(model, inputs, options) {
	const body = {
		model,
		...inputs,
	};

	if ("prompt" in body) {
		// Ploy's AI proxy rejects a top-level prompt (a stored-prompt
		// reference upstream); messages take precedence when both are given.
		if (!("messages" in body)) {
			body.messages = [{ role: "user", content: body.prompt }];
		}
		delete body.prompt;
	}

	if (options?.prefix !== undefined) {
		body.prefix = options.prefix;
	}

	return body;
}

function __ployGetAiRunUrl(baseUrl) {
	const runBaseUrl = baseUrl.replace(/\\/?v1\\/?$/, "/");
	return new URL(
		"run",
		runBaseUrl.endsWith("/") ? runBaseUrl : runBaseUrl + "/",
	).toString();
}

function __ployGetAiExtraHeaders(options) {
	return Object.fromEntries(
		Object.entries(options?.extraHeaders ?? {}).filter(([key]) => {
			const lowerKey = key.toLowerCase();
			return lowerKey !== "authorization" && lowerKey !== "content-type";
		}),
	);
}

function __ployAssertSupportedAiRunOptions(options) {
	if (options?.queueRequest === true) {
		throw new Error("env.AI.run() does not support queueRequest in Ploy.");
	}

	if (options?.gateway !== undefined) {
		throw new Error(
			"env.AI.run() does not support gateway overrides in Ploy. Use env.AI.gateway() when available.",
		);
	}

	if ((options?.tags?.length ?? 0) > 0) {
		throw new Error("env.AI.run() does not support tags in Ploy.");
	}
}

export function initializeAI(service, baseUrl, token) {
	return {
		aiGatewayLogId: null,
		...__ployInitializeAiDelegation(service, baseUrl, token),
		gateway(gatewayId) {
			return {
				async run() {
					throw new Error(
						"env.AI.gateway(" +
							JSON.stringify(gatewayId) +
							").run() is not implemented in Ploy.",
					);
				},
			};
		},
		async run(model, inputs, options) {
			__ployAssertSupportedAiRunOptions(options);
			const response = await service.fetch(__ployGetAiRunUrl(baseUrl), {
				method: "POST",
				headers: {
					...__ployGetAiExtraHeaders(options),
					"Content-Type": "application/json",
					Authorization: "Bearer " + token,
				},
				body: JSON.stringify(__ployNormalizeAiRunBody(model, inputs, options)),
			});

			if (options?.returnRawResponse || options?.websocket) {
				return response;
			}

			if (inputs?.stream === true) {
				if (!response.ok) {
					const errorText = await response.text();
					throw new Error(
						__ployCreateAiErrorMessage(
							response.status,
							errorText,
							"AI run failed with status " + String(response.status),
						),
					);
				}
				if (!response.body) {
					throw new Error("AI stream response body was empty");
				}
				return response.body;
			}

			const responseText = await response.text();
			if (!response.ok) {
				throw new Error(
					__ployCreateAiErrorMessage(
						response.status,
						responseText,
						"AI run failed with status " + String(response.status),
					),
				);
			}

			return JSON.parse(responseText);
		},
	};
}
`;

// Worker console override - prefixes all worker output with [__worker__] so it is visually
// distinct from handler/loader infrastructure logs in the same raw log stream. The prefix
// is stripped by tail.ts before logs are persisted, and replaced with `source: "worker"`
// metadata on the stored log entry, so it is never user-visible in the dashboard.
//
// Two interception points are needed:
//   1. console.* methods  — the common case
//   2. process.stdout/stderr.write — covers direct stream writes and any library that bypasses
//      console (e.g. process.stderr.write, piped output). In workerd with nodejs_compat,
//      console and process streams can be separate paths so both must be patched.
//
// __ployInConsole guards against double-prefixing: when a console.* call internally
// flushes through process.stdout.write the stream interceptor skips adding the prefix
// a second time.
//
// Unhandled promise rejections are caught and printed via console.error so they also
// get the [__worker__] tag in raw logs (they are additionally captured by workerd's tail
// mechanism as exceptions, arriving in tail.ts with source: "worker").
//
// This module is imported before the user worker module so the overrides are in place
// before any user code — including module-level side effects — executes.
// String and Error arguments share a maxLogLineChars budget per console call, and raw
// stream chunks are capped at it, inside the user isolate, so oversized text never
// reaches the trace buffer, the tail worker, or log ingestion. Plain objects pass
// through (measuring them would mean serializing every logged object) and are capped
// at storage. A limit of 0 disables truncation.
export function buildWorkerConsoleCode(
	logLevel?: string,
	maxLogLineChars: number = MAX_LOG_FIELD_CHARS,
): string {
	// Map level names to numeric thresholds for comparison.
	// Methods at or above the threshold are kept; below are nooped.
	// debug=0, info=1, log=1, warn=2, error=3
	// Default threshold when no logLevel is set: 0 (trace) — all logs come through.
	const levelMap: Record<string, number> = {
		trace: 0,
		debug: 1,
		info: 2,
		warn: 3,
		error: 4,
	};
	const threshold = logLevel ? (levelMap[logLevel] ?? 0) : 0;

	return `
import { getPloyWorkflowLogContext } from "./context-runtime.js";

const __ployTag = "[__worker__]";
const __ployThreshold = ${String(threshold)};
const __ployMaxLogLineChars = ${String(maxLogLineChars)};
const __ployTruncationSuffix = ${JSON.stringify(LOG_TRUNCATION_SUFFIX)};

// Never split a surrogate pair: a lone surrogate is rejected by Postgres jsonb.
const __ploySliceText = (text, max) => {
  const last = text.charCodeAt(max - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
  return text.slice(0, end) + __ployTruncationSuffix;
};

const __ployCapArg = (arg, budget) => {
  if (typeof arg === "string") {
    return arg.length > budget ? __ploySliceText(arg, budget) : arg;
  }
  return arg;
};

// The runtime serializes an Error argument to "Name: message" and drops its
// stack, so console.error(error) loses where the error came from. Logging the
// stack text keeps the frames the error issues are grouped by.
// A user-defined stack getter can throw or return a non-string; logging must
// not fail because of it.
const __ployErrorText = (arg) => {
  if (!(arg instanceof Error)) {
    return arg;
  }
  try {
    const stack = arg.stack;
    return typeof stack === "string" ? stack : String(arg.name) + ": " + String(arg.message);
  } catch {
    return arg;
  }
};

const __ployCapArgs = (rawArgs) => {
  const args = rawArgs.map(__ployErrorText);
  if (__ployMaxLogLineChars <= 0) {
    return args;
  }
  let budget = __ployMaxLogLineChars;
  return args.map((arg) => {
    const capped = __ployCapArg(arg, budget);
    if (typeof capped === "string") {
      budget = Math.max(0, budget - capped.length);
    }
    return capped;
  });
};

const __ploySuffixBytes = new TextEncoder().encode(__ployTruncationSuffix);
const __ployCapChunk = (chunk) => {
  if (__ployMaxLogLineChars <= 0) {
    return chunk;
  }
  if (typeof chunk === "string") {
    return chunk.length > __ployMaxLogLineChars ? __ploySliceText(chunk, __ployMaxLogLineChars) : chunk;
  }
  if (chunk instanceof Uint8Array && chunk.length > __ployMaxLogLineChars) {
    const capped = new Uint8Array(__ployMaxLogLineChars + __ploySuffixBytes.length);
    capped.set(chunk.subarray(0, __ployMaxLogLineChars));
    capped.set(__ploySuffixBytes, __ployMaxLogLineChars);
    return capped;
  }
  return chunk;
};

const __ployWorkflowLogMarker = "__ployInternalLogMeta";
const __ployBuildWorkflowLogMarker = () => {
  const workflowLogContext = getPloyWorkflowLogContext();
  if (!workflowLogContext) {
    return [];
  }
  return [{ [__ployWorkflowLogMarker]: { workflowStep: workflowLogContext } }];
};

// Prefix every non-empty line in a string chunk.
const __ployPrefixLines = (chunk) => {
  const s = __ployCapChunk(chunk);
  return typeof s === "string" ? s.replace(/^(.+)$/mg, __ployTag + " $1") : s;
};

// Guard: true while a console.* call is in flight so the stream interceptor
// below does not add a second prefix for the same write.
let __ployInConsole = false;

const __ployLog   = console.log.bind(console);
const __ployInfo  = console.info.bind(console);
const __ployWarn  = console.warn.bind(console);
const __ployError = console.error.bind(console);
const __ployDebug = console.debug.bind(console);
const __ployTrace = console.trace.bind(console);

const __ployWithWorkflowMarker = (args) => [...__ployCapArgs(args), ...__ployBuildWorkflowLogMarker()];

// Level values: trace=0, debug=1, info/log=2, warn=3, error=4 (always on)
const __ployNoop = () => {};
console.trace = __ployThreshold <= 0 ? (...args) => { __ployInConsole = true; __ployTrace(__ployTag, ...__ployWithWorkflowMarker(args)); __ployInConsole = false; } : __ployNoop;
console.debug = __ployThreshold <= 1 ? (...args) => { __ployInConsole = true; __ployDebug(__ployTag, ...__ployWithWorkflowMarker(args)); __ployInConsole = false; } : __ployNoop;
console.log   = __ployThreshold <= 2 ? (...args) => { __ployInConsole = true; __ployLog(__ployTag,   ...__ployWithWorkflowMarker(args)); __ployInConsole = false; } : __ployNoop;
console.info  = __ployThreshold <= 2 ? (...args) => { __ployInConsole = true; __ployInfo(__ployTag,  ...__ployWithWorkflowMarker(args)); __ployInConsole = false; } : __ployNoop;
console.warn  = __ployThreshold <= 3 ? (...args) => { __ployInConsole = true; __ployWarn(__ployTag,  ...__ployWithWorkflowMarker(args)); __ployInConsole = false; } : __ployNoop;
console.error = (...args) => { __ployInConsole = true; __ployError(__ployTag, ...__ployWithWorkflowMarker(args)); __ployInConsole = false; };

// Intercept direct process.stdout / process.stderr writes.
if (typeof process !== "undefined") {
  if (process.stdout?.write) {
    const __ployStdoutOrig = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk, enc, cb) =>
      __ployStdoutOrig(__ployInConsole ? chunk : __ployPrefixLines(chunk), enc, cb);
  }
  if (process.stderr?.write) {
    const __ployStderrOrig = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk, enc, cb) =>
      __ployStderrOrig(__ployInConsole ? chunk : __ployPrefixLines(chunk), enc, cb);
  }
}

// Tag unhandled promise rejections in raw logs.
// (workerd also captures these as tail exceptions tagged source:"worker" via tail.ts)
if (typeof addEventListener !== "undefined") {
  addEventListener("unhandledrejection", (event) => {
    console.error(${JSON.stringify(UNHANDLED_REJECTION_LOG)}, event.reason);
  });
}
`;
}

function isServiceUnavailableError(
	error: unknown,
): error is Error & { status: number; serviceName?: string } {
	return (
		error instanceof Error &&
		error.name === "PloyServiceUnavailableError" &&
		(error as { status?: unknown }).status === 503
	);
}

/**
 * The runtime stopped the deployment's JavaScript for spending its CPU limit,
 * either in a request or while the worker started up.
 */
export function isCpuLimitExceededError(error: unknown): error is Error {
	return (
		error instanceof Error && /exceeded CPU time limit/.test(error.message)
	);
}

/**
 * Attribution for a request the runtime cut off at the deployment's CPU limit:
 * the application's own work hit a platform limit, which the runtime confirms.
 */
const CPU_LIMIT_EXCEEDED_ATTRIBUTION: ResponseAttribution = {
	response_source: "application",
	failure_domain: "application_input",
	error_code: "cpu_limit_exceeded",
	attribution: "confirmed",
};

/**
 * A request answers 503, like other runtime resource limits. Platform callers
 * (queue, timer, cron, and workflow delivery) get a 500 instead: they retry
 * 502-504 as transient, and running the same over-budget job again would only
 * hit the limit again.
 */
export function cpuLimitExceededResponse(
	error: Error,
	trustedInternal: boolean,
): Response {
	const startup = /during startup/.test(error.message);
	return new Response(
		startup
			? "Worker exceeded its CPU time limit while starting up.\n"
			: "Worker exceeded its CPU time limit.\n",
		{
			status: trustedInternal ? 500 : 503,
			headers: {
				"Content-Type": "text/plain; charset=utf-8",
				"Cache-Control": "no-store",
			},
		},
	);
}

/**
 * The runtime stopped the deployment's worker at its memory limit, or refuses
 * to load it for a moment because that happened repeatedly.
 */
export function isMemoryLimitExceededError(error: unknown): error is Error {
	return error instanceof Error && /exceeded memory limit/.test(error.message);
}

function isWorkerPaused(error: Error): boolean {
	return /is paused/.test(error.message);
}

export function memoryLimitExceededAttribution(
	error: Error,
): ResponseAttribution {
	return {
		...CPU_LIMIT_EXCEEDED_ATTRIBUTION,
		error_code: isWorkerPaused(error)
			? "memory_limit_paused"
			: "memory_limit_exceeded",
	};
}

/**
 * Unlike a job over its CPU limit, one that ends with its worker may only have
 * run beside the request that filled the memory. So platform callers get a
 * status they retry, too.
 */
export function memoryLimitExceededResponse(error: Error): Response {
	return new Response(
		isWorkerPaused(error)
			? "Worker exceeded its memory limit repeatedly and is paused for a moment.\n"
			: "Worker exceeded its memory limit.\n",
		{
			status: 503,
			headers: {
				"Content-Type": "text/plain; charset=utf-8",
				"Cache-Control": "no-store",
			},
		},
	);
}

const INVOCATION_LABELS: Record<WorkerInvocationKind, string> = {
	request: "Request",
	cron: "Cron run",
	queue: "Queue message",
	timer: "Timer",
	workflow: "Workflow execution",
	email: "Email delivery",
};

/**
 * The runtime log line for a deployment the runtime stopped at its CPU limit,
 * naming the limit it ran into. The runtime itself logs nothing, so without it
 * the deployment's logs would not say why the invocation failed.
 */
export function cpuLimitExceededLogMessage(
	error: Error,
	kind: WorkerInvocationKind,
	limitsMs: { invocation?: number; startup?: number },
): string {
	if (/during startup/.test(error.message)) {
		const limit = limitsMs.startup ? ` of ${limitsMs.startup} ms` : "";
		return `Worker used more than its startup CPU time limit${limit} running top-level code and was stopped. Defer heavy initialization until a request needs it.`;
	}
	const limit = limitsMs.invocation ? ` of ${limitsMs.invocation} ms` : "";
	return `${INVOCATION_LABELS[kind]} used more than its CPU time limit${limit} and was stopped.`;
}

export function memoryLimitExceededLogMessage(
	error: Error,
	kind: WorkerInvocationKind,
): string {
	return isWorkerPaused(error)
		? `${INVOCATION_LABELS[kind]} was not run: the worker exceeded its memory limit repeatedly and is paused for a moment.`
		: `${INVOCATION_LABELS[kind]} was stopped because the worker exceeded its memory limit.`;
}

function createServiceUnavailableError(
	serviceName: string,
	error?: unknown,
): Error & { status: number; serviceName: string } {
	const detail =
		error instanceof Error
			? error.message
			: error !== undefined
				? String(error)
				: undefined;
	const serviceError = new Error(
		detail
			? `${serviceName} service is temporarily unavailable: ${detail}`
			: `${serviceName} service is temporarily unavailable`,
		{ cause: error },
	) as Error & { status: number; serviceName: string };
	serviceError.name = "PloyServiceUnavailableError";
	serviceError.status = 503;
	serviceError.serviceName = serviceName;
	return serviceError;
}

export function withTraceHeaders(
	response: Response,
	projectId: string,
	deploymentId: string,
): Response {
	const result = new Response(response.body, response);
	result.headers.set("x-ploy-project-id", projectId);
	result.headers.set("x-ploy-deployment-id", deploymentId);
	return result;
}

const MINIMUM_COMPRESSION_SIZE = 1024;

function acceptsGzip(acceptEncoding: string | null): boolean {
	if (!acceptEncoding) {
		return false;
	}

	let wildcardQuality: number | undefined;
	for (const value of acceptEncoding.split(",")) {
		const [rawEncoding, ...parameters] = value.split(";");
		const encoding = rawEncoding?.trim().toLowerCase();
		const qualityParameter = parameters.find((parameter) =>
			parameter.trim().toLowerCase().startsWith("q="),
		);
		const quality = qualityParameter
			? Number.parseFloat(qualityParameter.trim().slice(2))
			: 1;
		const acceptableQuality = Number.isFinite(quality) ? quality : 0;

		if (encoding === "gzip") {
			return acceptableQuality > 0;
		}
		if (encoding === "*") {
			wildcardQuality = acceptableQuality;
		}
	}

	return wildcardQuality !== undefined && wildcardQuality > 0;
}

function isCompressibleContentType(contentType: string | null): boolean {
	if (!contentType) {
		return false;
	}

	const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase();
	if (mediaType === "text/event-stream") {
		return false;
	}

	return (
		mediaType?.startsWith("text/") ||
		mediaType === "application/javascript" ||
		mediaType === "application/json" ||
		mediaType === "application/manifest+json" ||
		mediaType === "application/wasm" ||
		mediaType === "application/xhtml+xml" ||
		mediaType === "application/xml" ||
		mediaType === "image/svg+xml" ||
		mediaType?.endsWith("+json") ||
		mediaType?.endsWith("+xml")
	);
}

function appendAcceptEncodingVary(headers: Headers): void {
	const vary = headers.get("Vary");
	if (vary === "*") {
		return;
	}

	const values = vary?.split(",").map((value) => value.trim().toLowerCase());
	if (values?.includes("accept-encoding")) {
		return;
	}

	headers.set("Vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
}

export function compressResponse(
	request: Request,
	response: Response,
): Response {
	if (
		request.method === "HEAD" ||
		response.body === null ||
		response.status < 200 ||
		response.status === 204 ||
		response.status === 205 ||
		response.status === 206 ||
		response.status === 304 ||
		response.headers.has("Content-Encoding") ||
		response.headers.has("Content-Range") ||
		response.headers
			.get("Cache-Control")
			?.split(",")
			.some((directive) => directive.trim().toLowerCase() === "no-transform") ||
		!isCompressibleContentType(response.headers.get("Content-Type"))
	) {
		return response;
	}

	const contentLength = response.headers.get("Content-Length");
	if (
		contentLength !== null &&
		Number.parseInt(contentLength, 10) < MINIMUM_COMPRESSION_SIZE
	) {
		return response;
	}

	const headers = new Headers(response.headers);
	appendAcceptEncodingVary(headers);
	if (!acceptsGzip(request.headers.get("Accept-Encoding"))) {
		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	}

	headers.set("Content-Encoding", "gzip");
	headers.delete("Content-Length");
	const entityTag = headers.get("ETag");
	if (entityTag?.startsWith('"')) {
		headers.set("ETag", `W/${entityTag}`);
	}
	const responseInit: ResponseInit & { encodeBody: "manual" } = {
		status: response.status,
		statusText: response.statusText,
		headers,
		encodeBody: "manual",
	};

	return new Response(
		response.body.pipeThrough(new CompressionStream("gzip")),
		responseInit,
	);
}

/** Answer for every request of an organization over its monthly allowance. */
export function usageLimitedResponse(): Response {
	return new Response(
		"This app has used its plan's monthly CPU allowance. Its owner can upgrade the plan to restore it.",
		{
			status: 402,
			headers: {
				"Cache-Control": "no-store",
				"Content-Type": "text/plain; charset=utf-8",
			},
		},
	);
}

/**
 * What a trusted internal request invokes. The public ingress strips every
 * `X-Ploy-*` header, so only the platform's own job dispatchers can select a
 * job's larger CPU budget.
 */
export function invocationKind(request: Request): WorkerInvocationKind {
	return workerInvocationKind((name) => request.headers.get(name));
}

/**
 * CPU limit for one invocation. Jobs use their own limit; a resolver that
 * predates job limits leaves them on the request limit.
 */
export function invocationCpuLimitMs(
	deployment: Pick<ResolvedDeployment, "cpuLimitMs" | "jobCpuLimitsMs">,
	kind: WorkerInvocationKind,
): number | undefined {
	if (kind === "request" || !deployment.jobCpuLimitsMs) {
		return deployment.cpuLimitMs;
	}
	return deployment.jobCpuLimitsMs[kind];
}

/**
 * Options for a deployment's entrypoint. `cpuMs` caps the JavaScript time of
 * each request so one request cannot hold the isolate thread indefinitely.
 */
export function entrypointOptions(
	cpuLimitMs: number | undefined,
): { limits: { cpuMs: number } } | undefined {
	if (
		cpuLimitMs === undefined ||
		!Number.isInteger(cpuLimitMs) ||
		cpuLimitMs <= 0
	) {
		return undefined;
	}
	return { limits: { cpuMs: cpuLimitMs } };
}

const DEFAULT_STARTUP_CPU_LIMIT_MS = 5_000;

/**
 * Limits on a deployment's startup: its top-level code, run when the worker
 * loads outside any request, and modules it loads with `import()`. The
 * per-request limit cannot cover this. `WORKER_STARTUP_CPU_LIMIT_MS` overrides
 * the default; `0` turns it off.
 */
export function workerStartupLimits(
	raw: string | undefined,
): { limits: { startupCpuMs: number } } | Record<string, never> {
	let limitMs = DEFAULT_STARTUP_CPU_LIMIT_MS;
	const value = raw?.trim();
	if (value) {
		const parsed = Number(value);
		if (Number.isInteger(parsed) && parsed >= 0) {
			limitMs = parsed;
		}
	}
	return limitMs > 0 ? { limits: { startupCpuMs: limitMs } } : {};
}
type LoadableDeployment = ResolvedDeployment & { deploymentId: string };

/**
 * The loader id of a deployment's cached worker. A cached worker keeps the
 * service-binding targets it was loaded with, so those targets are part of its
 * identity: a new deployment of a bound project loads a fresh copy of this
 * worker instead of invoking the retired deployment.
 */
function deploymentLoaderId(deployment: LoadableDeployment): string {
	const serviceTargets = [
		...(deployment.serviceBindings ?? []).map(
			(b) => `${b.bindingName}:${b.targetDeploymentId}`,
		),
		...(deployment.unavailableServiceBindings ?? []).map(
			(name) => `${name}:none`,
		),
	].join(",");
	return [
		userWorkerId(deployment.projectId, deployment.deploymentId),
		`bindings:${workerBindingIdentity(deployment)}`,
		serviceTargets ? `sv:${serviceTargets}` : null,
		// A cached worker also keeps its outbound service.
		deployment.requestLogs === "off" ? "logs:off" : null,
	]
		.filter((part) => part !== null)
		.join("-");
}

interface LoadDeploymentWorkerOptions {
	/** Null loads a worker of its own that the loader never caches or shares. */
	loaderId: string | null;
	timer?: RequestTimer;
	/** Report the worker's logs and usage to the tail worker. */
	tail: boolean;
}

/**
 * Loads a deployment's worker: its modules from storage, the platform runtime
 * modules and wrapper, its env, and its startup limits. Serving and the build
 * preflight both load through here, so a deployment that cannot start fails
 * its preflight exactly where it would fail serving traffic.
 */
function loadDeploymentWorker(
	env: Env,
	ctx: HandlerContext,
	deployment: LoadableDeployment,
	dynamicBuildManifest: BuildManifest | null,
	options: LoadDeploymentWorkerOptions,
): Worker {
	const { projectId, deploymentId, environmentVariables, ai } = deployment;
	const fsDir = `sites/${projectId}/${deploymentId}/`;
	const currentRegion = env.REGION ?? "us-central1";
	const dbPrimaryRegion = env.DB_PRIMARY_REGION ?? "us-central1";
	const databaseBindings = deployment.databaseBindings ?? [];
	const queueBindings = deployment.queueBindings ?? [];
	const cacheBindings = deployment.cacheBindings ?? [];
	const stateBindings = deployment.stateBindings ?? [];
	const fsBindings = deployment.fsBindings ?? [];
	const workflowBindings = deployment.workflowBindings ?? [];
	const timerBindings = deployment.timerBindings ?? [];
	const sandboxBindings = deployment.sandboxBindings ?? [];
	const serviceBindings = deployment.serviceBindings ?? [];
	const unavailableServiceBindings =
		deployment.unavailableServiceBindings ?? [];
	const hasDBBindings = databaseBindings.length > 0;
	const hasQueueBindings = queueBindings.length > 0;
	const hasCacheBindings = cacheBindings.length > 0;
	const hasStateBindings = stateBindings.length > 0;
	const hasFsBindings = fsBindings.length > 0;
	const hasWorkflowBindings = workflowBindings.length > 0;
	const hasTimerBindings = timerBindings.length > 0;
	const hasSandboxBindings = sandboxBindings.length > 0;
	const hasServiceBindings =
		serviceBindings.length > 0 || unavailableServiceBindings.length > 0;
	const hasAI = ai === true;
	// Only a deployment whose manifest opts in gets the ISR cache bindings.
	const nextjsCache = usesNextjsIsrCache(dynamicBuildManifest);

	return env.loader.get(options.loaderId, async () => {
		const { modules, hasHandlers, entrypointKey } = await timeWorkerLoad(
			options.timer,
			() => loadModulesFromFiles(fsDir, env, dynamicBuildManifest),
		)();

		const workerKey = entrypointKey;

		if (!workerKey) {
			throw new Error("Bundled worker entrypoint not found in modules");
		}

		// Find handlers.js key if present (for Next.js queue/workflow handlers)
		const handlersKey = hasHandlers
			? Object.keys(modules).find((key) => key.endsWith("handlers.js"))
			: undefined;

		// Only inject runtimes if in primary region (for DB) or we have any bindings
		const shouldInjectDB = currentRegion === dbPrimaryRegion && hasDBBindings;
		const hasAuthBinding = !!deployment.authBinding;
		// Receive-only projects need the runtime too: forward() and
		// reply() go through the same scoped endpoint.
		const hasEmailBinding = !!deployment.emailBinding;
		const aiCredential = hasAI
			? await aiScopeCredential({ projectId, deploymentId })
			: undefined;
		const moduleEnvironmentVariables = {
			...(environmentVariables ?? {}),
			...(hasAI
				? {
						PLOY_AI_URL: "http://ai/v1",
						PLOY_AI_TOKEN: aiCredential!.token,
					}
				: {}),
		};
		const hasEnvVars = Object.keys(moduleEnvironmentVariables).length > 0;
		const shouldInjectBindings =
			shouldInjectDB ||
			hasQueueBindings ||
			hasCacheBindings ||
			hasStateBindings ||
			hasFsBindings ||
			hasWorkflowBindings ||
			hasTimerBindings ||
			hasSandboxBindings ||
			hasServiceBindings ||
			hasAI ||
			hasAuthBinding ||
			hasEmailBinding ||
			hasEnvVars;

		// Always inject worker-console and context-runtime for every worker,
		// regardless of whether bindings are present (fixes coverage gap for binding-free workers)
		modules["__ploy_runtime/worker-console.js"] = {
			js: buildWorkerConsoleCode(
				deployment.logLevel,
				deployment.maxLogLineChars,
			),
		};
		modules["__ploy_runtime/context-runtime.js"] = {
			js: PLOY_CONTEXT_RUNTIME_CODE,
		};
		if (nextjsCache) {
			modules["__ploy_runtime/nextjs-cache-runtime.js"] = {
				js: NEXTJS_CACHE_RUNTIME_CODE,
			};
		}

		if (shouldInjectBindings) {
			// Add runtime modules as needed (worker-console and context-runtime always injected above)
			if (shouldInjectDB) {
				modules["__ploy_runtime/db-runtime.js"] = {
					js: DB_RUNTIME_CODE_PRODUCTION,
				};
			}
			if (hasQueueBindings) {
				modules["__ploy_runtime/queue-runtime.js"] = {
					js: QUEUE_RUNTIME_CODE,
				};
			}
			if (hasStateBindings) {
				modules["__ploy_runtime/broker-retry.js"] = {
					js: BROKER_RETRY_CODE,
				};
			}
			if (hasCacheBindings) {
				modules["__ploy_runtime/cache-runtime.js"] = {
					js: CACHE_RUNTIME_CODE,
				};
			}
			if (hasStateBindings) {
				modules["__ploy_runtime/state-runtime.js"] = {
					js: STATE_RUNTIME_CODE,
				};
			}
			if (hasFsBindings) {
				modules["__ploy_runtime/fs-runtime.js"] = {
					js: FS_RUNTIME_CODE,
				};
			}
			if (hasWorkflowBindings) {
				modules["__ploy_runtime/workflow-runtime.js"] = {
					js: WORKFLOW_RUNTIME_CODE,
				};
			}
			if (hasTimerBindings) {
				modules["__ploy_runtime/timer-runtime.js"] = {
					js: TIMER_RUNTIME_CODE,
				};
			}
			if (aiCredential) {
				modules["__ploy_runtime/ai-runtime.js"] = {
					js: AI_RUNTIME_CODE,
				};
				modules["__ploy_runtime/ai-credential.js"] = {
					js: aiCredentialRuntimeCode(aiCredential),
				};
			}
			if (hasSandboxBindings) {
				modules["__ploy_runtime/sandbox-runtime.js"] = {
					js: SANDBOX_RUNTIME_CODE,
				};
				modules["__ploy_runtime/sandbox-capabilities.js"] = {
					js: SANDBOX_CAPABILITIES_RUNTIME_CODE,
				};
			}
			if (hasServiceBindings) {
				modules["__ploy_runtime/service-runtime.js"] = {
					js: SERVICE_RUNTIME_CODE,
				};
			}
			if (hasAuthBinding) {
				modules["__ploy_runtime/auth-runtime.js"] = {
					js: AUTH_RUNTIME_CODE,
				};
			}
			if (hasEmailBinding) {
				modules["__ploy_runtime/email-runtime.js"] = {
					js: EMAIL_RUNTIME_CODE,
				};
			}
			if (hasEnvVars) {
				// Generate env-inject module that sets process.env before user code.
				// This is a separate module so ESM import ordering guarantees
				// it runs before the user worker module is evaluated.
				const envInjectCode = `if (typeof process !== "undefined" && process.env) {\n${Object.entries(
					moduleEnvironmentVariables,
				)
					.map(
						([key, value]) =>
							`\tprocess.env[${JSON.stringify(key)}] = ${JSON.stringify(value)};`,
					)
					.join("\n")}\n}`;
				modules["__ploy_runtime/env-inject.js"] = {
					js: envInjectCode,
				};
			}
		}

		// Always create wrapper (even without bindings) so worker-console is applied to all workers
		const wrapperCode = generateWrapperCode({
			workerKey,
			projectId,
			deploymentId,
			organizationId: deployment.organizationId,
			hasAI,
			databaseBindings: shouldInjectDB ? databaseBindings : [],
			queueBindings,
			cacheBindings,
			stateBindings,
			fsBindings,
			fsStringBody: deployment.fsStringBody === true,
			workflowBindings,
			timerBindings,
			sandboxBindings,
			serviceBindings,
			unavailableServiceBindings,
			authBinding: deployment.authBinding,
			emailBinding: deployment.emailBinding,
			handlersKey,
			assetsBinding: dynamicBuildManifest?.assets?.binding,
			environmentVariables: moduleEnvironmentVariables,
			publicProtocol: resolvePublicProtocol(env),
			...(nextjsCache ? { nextjsCache } : {}),
		});
		modules["__ploy_wrapper.js"] = { js: wrapperCode };

		const scopes = runtimeServiceScopes({
			organizationId: deployment.organizationId,
			projectId,
			deploymentId,
			databaseIds: databaseBindings.map((b) => b.databaseId),
			brokerResources: [
				...queueBindings.map((b) => ({
					type: "queue" as const,
					id: b.queueId,
					name: b.queueName,
				})),
				...cacheBindings.map((b) => ({
					type: "cache" as const,
					id: b.cacheId,
					name: b.cacheName,
				})),
				...stateBindings.map((b) => ({
					type: "state" as const,
					id: b.stateId,
					name: b.stateName,
				})),
				...workflowBindings.map((b) => ({
					type: "workflow" as const,
					id: b.workflowId,
					name: b.workflowName,
				})),
				...timerBindings.map((b) => ({
					type: "timer" as const,
					id: b.timerId,
					name: b.timerName,
				})),
			],
			hasAuthBinding,
			hasEmailBinding,
			hasAssetsBinding: !!dynamicBuildManifest?.assets?.binding,
			hasSandboxBindings,
			fileStorages: fsBindings.map((b) => ({
				fsId: b.fsId,
				fsName: b.fsName,
				maxObjectSize: resolveFsMaxObjectSize(
					b.maxObjectSize,
					env.FS_MAX_OBJECT_SIZE ? Number(env.FS_MAX_OBJECT_SIZE) : undefined,
				),
			})),
			nextjsCache,
		});
		const scopedService = (props: ScopedServiceProps) =>
			ctx.exports.PloyScopedService({
				props: {
					...props,
					projectId,
					...(deployment.requestLogs === "off" && { requestLogs: "off" }),
				},
			});

		return {
			compatibilityDate: "2025-09-15",
			// The build side (wrangler's @cloudflare/unenv-preset) keys off the
			// project's own compatibility date and leaves every node module it
			// considers runtime-provided as a bare import in the bundle. Since
			// the date here is pinned, each of those modules must be enabled
			// explicitly or workers built with a newer project date fail to
			// start with `No such module "node:x"`. Keep this list in sync
			// with the preset's date-gated native modules (see its
			// get*Overrides functions).
			compatibilityFlags: [
				// The wrapper and customer code share this isolate. Without
				// this flag `import { env } from "cloudflare:workers"` hands
				// customer code the wrapper's private platform bindings.
				"disallow_importable_env",
				"nodejs_compat",
				"nodejs_als",
				"enable_nodejs_http_modules",
				"enable_nodejs_http_server_modules",
				"enable_nodejs_http2_module",
				"enable_nodejs_fs_module",
				"enable_nodejs_os_module",
				"enable_nodejs_vm_module",
				"enable_nodejs_process_v2",
				"enable_nodejs_tty_module",
				"enable_nodejs_punycode_module",
				"enable_nodejs_console_module",
				"enable_nodejs_cluster_module",
				"enable_nodejs_domain_module",
				"enable_nodejs_wasi_module",
				"enable_nodejs_trace_events_module",
				"enable_nodejs_inspector_module",
				"enable_nodejs_sqlite_module",
				"enable_nodejs_dgram_module",
				"enable_nodejs_stream_wrap_module",
				"enable_nodejs_repl_module",
				"enable_nodejs_v8_module",
				"enable_nodejs_child_process_module",
				"enable_nodejs_worker_threads_module",
				"enable_nodejs_readline_module",
				"enable_nodejs_perf_hooks_module",
				"experimental",
			],

			allowExperimental: true,
			mainModule: "__ploy_wrapper.js",

			...workerStartupLimits(env.WORKER_STARTUP_CPU_LIMIT_MS),

			modules,

			env: {
				// Platform services reach the isolate only through loopback
				// entrypoints pinned to this deployment's own resources.
				...(scopes.db ? { __ployDb: scopedService(scopes.db) } : {}),
				...(scopes.broker
					? { __ployBroker: scopedService(scopes.broker) }
					: {}),
				...(scopes.fs ? { __ployFs: scopedService(scopes.fs) } : {}),
				...(scopes.internal
					? { __ployInternal: scopedService(scopes.internal) }
					: {}),
				...(scopes.primary
					? { __ployPrimary: scopedService(scopes.primary) }
					: {}),
				// Inject AI bindings only if ai: true in ploy.yaml
				...(hasAI
					? {
							__ployAi: env.ai,
							__ployAiToken: ctx.exports.PloyAiTokenService({
								props: { aiTokenScope: { projectId, deploymentId } },
							}),
						}
					: {}),
				// The loopback signs the deployment's scope into every sandbox
				// call, so the control plane trusts it instead of the body.
				...(scopes.sandbox
					? { __ploySandbox: scopedService(scopes.sandbox) }
					: {}),
				// One private fetcher per service binding, each pinned by its
				// props to the deployment that binding targets.
				...Object.fromEntries(
					serviceBindings.map((b) => [
						`__ployService_${b.bindingName}`,
						ctx.exports.PloyDeploymentService({
							props: {
								bindingName: b.bindingName,
								targetProjectId: b.targetProjectId,
								targetDeploymentId: b.targetDeploymentId,
								targetHost: b.targetHost,
								callerProjectId: projectId,
								callerDeploymentId: deploymentId,
								callerOrganizationId: deployment.organizationId,
							},
						}),
					]),
				),
				// Next.js ISR cache: the broker cache pinned to this deployment
				// and a binding to the deployment itself for background
				// revalidation. The wrapper exposes only a facade over both.
				...(scopes.nextjsCache
					? {
							__ployNextCache: scopedService(scopes.nextjsCache),
							__ployNextSelf: ctx.exports.PloyDeploymentService({
								props: nextjsSelfServiceProps(
									deployment.organizationId,
									projectId,
									deploymentId,
								),
							}),
						}
					: {}),
				// Environment variables are injected under env.vars. Always
				// bound, even when empty: the generated types declare `vars`
				// unconditionally, since a variable can reach the worker
				// without being declared in ploy.yaml.
				vars: environmentVariables ?? {},
			},

			// Outbound worker handles AI routing and internet access
			globalOutbound:
				deployment.requestLogs === "off"
					? ctx.exports.PloyAnonymousOutbound({
							props: { outboundProjectId: projectId },
						})
					: env.outbound,

			tails: options.tail ? [env.userTail] : [],
		};
	});
}

/**
 * Builds a deployment's worker the way serving would and runs its startup,
 * through the wrapper's preflight entrypoint, which answers by itself: no
 * customer handler runs. The worker is loaded under no loader id, so the
 * cache that serves traffic never holds it, and without a tail, so the load is
 * not reported as one of the deployment's requests.
 */
async function startDeploymentWorker(
	env: Env,
	ctx: HandlerContext,
	deployment: LoadableDeployment,
): Promise<void> {
	if (!getS3Config(env)) {
		throw createServiceUnavailableError("storage");
	}
	// Read directly rather than through the serving cache: a failed read here
	// must not be cached as a deployment without a manifest.
	const manifest = await loadBuildManifest(
		`sites/${deployment.projectId}/${deployment.deploymentId}/`,
		env,
	);
	const worker = loadDeploymentWorker(env, ctx, deployment, manifest, {
		loaderId: null,
		tail: false,
	});
	const response = await worker
		.getEntrypoint(PREFLIGHT_ENTRYPOINT)
		.fetch(new Request("http://preflight/"));
	await response.body?.cancel();
}

/**
 * The reason a deployment failed its preflight, as its build log shows it.
 */
function preflightFailureMessage(env: Env, error: unknown): string {
	if (isCpuLimitExceededError(error)) {
		const startup = workerStartupLimits(env.WORKER_STARTUP_CPU_LIMIT_MS);
		return cpuLimitExceededLogMessage(error, "request", {
			startup: "limits" in startup ? startup.limits.startupCpuMs : undefined,
		});
	}
	if (isMemoryLimitExceededError(error)) {
		return "Worker used more memory than its limit running top-level code and was stopped. Defer heavy initialization until a request needs it.";
	}
	return error instanceof Error ? error.message : String(error);
}

// noinspection JSUnusedGlobalSymbols
// Served on the handler's own preflight socket (workerd.capnp), which only the
// builder can reach. No customer worker holds a binding to it.
export const PloyPreflightService = {
	async fetch(
		request: Request,
		env: Env,
		ctx: HandlerContext,
	): Promise<Response> {
		return await handlePreflightRequest(request, {
			resolve: (target) => resolvePreflightDeployment(env.internal, target),
			start: (deployment) => startDeploymentWorker(env, ctx, deployment),
			isUnavailable: isServiceUnavailableError,
			describe: (error) => preflightFailureMessage(env, error),
		});
	},
};

/**
 * `RESPONSE_COMPRESSION=edge` leaves compression to the edge proxy, which
 * compresses on many cores instead of the handler's single isolate thread.
 */
export function compressHandlerResponse(
	request: Request,
	response: Response,
	mode: string | undefined,
): Response {
	if (mode?.trim().toLowerCase() === "edge") {
		return response;
	}
	return compressResponse(request, response);
}

function createServiceUnavailableResponse(
	error: Error & { serviceName?: string },
	request?: Request,
): Response {
	const serviceName = error.serviceName ?? "internal";
	const message =
		error.message || `${serviceName} service is temporarily unavailable`;
	const accept = request?.headers.get("Accept") ?? "";
	const prefersJson =
		accept.includes("application/json") ||
		request?.headers.get("X-Requested-With") === "XMLHttpRequest";

	if (prefersJson) {
		return new Response(
			JSON.stringify({
				error: message,
				service: serviceName,
			}),
			{
				status: 503,
				headers: { "Content-Type": "application/json" },
			},
		);
	}

	return new Response(message, {
		status: 503,
		headers: { "Content-Type": "text/plain; charset=utf-8" },
	});
}

interface CachedValue<T> {
	value: T;
	expiration: number;
}

interface Fetcher {
	fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
}

interface Env extends DiagnosticEnv {
	/** Header the edge sets to the client address (see public-ingress.ts). */
	PLOY_CLIENT_IP_HEADER?: string;
	loader: {
		get: (id: string | null, factory: () => Promise<WorkerConfig>) => Worker;
		drop?: (id: string) => boolean;
	};
	internal: Fetcher;
	ai: Fetcher;
	outbound: Fetcher;
	s3: Fetcher;
	internet: Fetcher;
	db: Fetcher;
	broker: Fetcher;
	sandbox: Fetcher;
	primary: Fetcher;
	tail: any;
	userTail: Fetcher;
	memoryCache: {
		read: <T>(
			key: string,
			factory: (key: string) => Promise<CachedValue<T>>,
		) => Promise<T>;
	};
	S3_BUCKET?: string;
	S3_ENDPOINT?: string;
	S3_REGION?: string;
	S3_ACCESS_KEY_ID?: string;
	S3_SECRET_ACCESS_KEY?: string;
	/** Separate origin serving File Storage signed URLs. */
	PLOY_FILES_ORIGIN?: string;
	/** Platform cap on a File Storage object, in bytes. */
	FS_MAX_OBJECT_SIZE?: string;
	DB_STORAGE_DIR?: string;
	REGION?: string;
	DB_PRIMARY_REGION?: string;
	DEPLOYMENT_CACHE_TTL_MS?: string;
	DEPLOYMENT_CACHE_NEGATIVE_TTL_MS?: string;
	DEPLOYMENT_CACHE_STALE_IF_ERROR_MS?: string;
	PUBLIC_PROTOCOL?: string;
	NODE_ENV?: string;
	PLOY_TIMING_SAMPLE_RATE?: string;
	RESPONSE_COMPRESSION?: string;
	WORKER_STARTUP_CPU_LIMIT_MS?: string;
	TENANT_CPU_SHARE_LIMIT?: string;
	REPLACED_WORKER_DROP_AFTER_MS?: string;
	/** Ingress proxy ranges allowed to set X-Real-IP for web analytics. */
	WEB_ANALYTICS_TRUSTED_PROXY_CIDRS?: string;
}

const throttledTenants = new ThrottledTenants();
const oldCopies = new OldCopies();

function dropOldCopies(env: Env): void {
	const dropAfterMs = replacedWorkerDropAfterMs(
		env.REPLACED_WORKER_DROP_AFTER_MS,
	);
	if (dropAfterMs > 0) {
		oldCopies.sweep(dropAfterMs, (loaderId) => {
			try {
				// Only Ploy's workerd build has drop(); others keep the workers as before.
				env.loader.drop?.(loaderId);
			} catch {
				// This runs once an answer is ready, which must not get lost. The text is
				// fixed, as the request may belong to another project than the worker.
				// eslint-disable-next-line no-console
				console.error("[handler] Could not unload a replaced worker");
			}
		});
	}
}

function createBuildingPageResponse(
	buildUrl: string,
	method: string,
): Response {
	const safeBuildUrl = buildUrl.replace(/[&<>"']/g, (character) => {
		const entities: Record<string, string> = {
			"&": "&amp;",
			"<": "&lt;",
			">": "&gt;",
			'"': "&quot;",
			"'": "&#39;",
		};
		return entities[character];
	});
	const html = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<meta http-equiv="refresh" content="5">
	<title>Deployment is building</title>
	<style>
		* { box-sizing: border-box; }
		body { margin: 0; min-height: 100vh; background: #000; color: #ededed; font-family: Arial, Helvetica, sans-serif; text-align: center; }
		main { position: absolute; top: 17%; left: 50%; transform: translateX(-50%); width: min(100% - 32px, 680px); }
		.spinner { display: block; width: 28px; height: 28px; margin: 0 auto 28px; border: 3px solid #444; border-top-color: #ededed; border-radius: 50%; animation: spin 900ms linear infinite; }
		h1 { margin: 0 0 36px; font-size: clamp(30px, 5vw, 48px); letter-spacing: -0.04em; line-height: 1.1; }
		a { display: inline-flex; align-items: center; gap: 22px; padding: 16px 26px; border: 1px solid #333; border-radius: 999px; color: inherit; font-size: 20px; text-decoration: none; }
		a:hover, a:focus-visible { border-color: #888; }
		.dot { width: 14px; height: 14px; border-radius: 50%; background: #f5a623; }
		.external { width: 20px; height: 20px; color: #999; flex-shrink: 0; }
		footer { position: fixed; bottom: 24px; width: 100%; padding: 0 16px; color: #999; font-size: 18px; }
		@keyframes spin { to { transform: rotate(360deg); } }
		@media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
	</style>
</head>
<body>
	<main>
		<span class="spinner" role="status" aria-label="Building"></span>
		<h1>Deployment is building</h1>
		<a href="${safeBuildUrl}" target="_blank" rel="noopener noreferrer"><span class="dot" aria-hidden="true"></span>View Build <svg class="external" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6M10 14 21 3M21 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h6" /></svg></a>
	</main>
	<footer>This page will update once the build completes.</footer>
</body>
</html>`;

	return new Response(method === "HEAD" ? null : html, {
		status: 200,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"X-Robots-Tag": "noindex",
		},
	});
}

/**
 * Protocol clients use to reach deployments. The platform edge terminates TLS
 * and forwards plain HTTP to workerd, so this cannot be derived from the
 * incoming request — it is configuration.
 *
 * `PUBLIC_PROTOCOL` wins when set (`http` or `https`); otherwise production
 * defaults to https, matching how deployment URLs are built for the dashboard
 * (`constructPloyUrls`). Self-hosted stacks serving deployments without TLS can
 * pin `PUBLIC_PROTOCOL=http`.
 */
/**
 * Headers for the `/_ploy/auth/*` proxy hop. Only the browser headers auth
 * needs are forwarded; the public origin and client IP are derived here, after
 * public ingress has stripped any client-supplied `X-Ploy-*` headers.
 */
export function authProxyHeaders(
	request: Request,
	context: {
		requestId: string;
		attemptId: string;
		publicOrigin: string;
		/**
		 * True behind the platform edge (`PLOY_CLIENT_IP_HEADER` set): public
		 * ingress replaced `X-Real-IP` with the client address the edge observed,
		 * and the socket peer is only the edge proxy.
		 */
		trustedClientIpHeader?: boolean;
	},
): Record<string, string> {
	const headers: Record<string, string> = {
		"X-Request-Id": context.requestId,
		"X-Ploy-Attempt-Id": context.attemptId,
		"X-Ploy-Public-Origin": context.publicOrigin,
		// Marks public traffic, so server-only routes such as provider tokens and
		// browser-only routes such as analytics consent can tell it apart.
		"X-Ploy-Auth-Transport": "browser",

		"Content-Type": request.headers.get("Content-Type") ?? "application/json",
	};
	for (const name of [
		"Authorization",
		"Cookie",
		"Origin",
		"Accept",
		// Named in a project's sign-in records, when it keeps them.
		"User-Agent",
	]) {
		const value = request.headers.get(name);
		if (value) {
			headers[name] = value;
		}
	}
	// Ploy Auth keys its per-IP limits on this. Behind the edge the socket peer
	// is the edge proxy (one shared bucket for every visitor), so only the
	// ingress-set X-Real-IP counts there; otherwise the peer, without its port.
	const clientIp = context.trustedClientIpHeader
		? normalizeClientIp(request.headers.get("X-Real-IP"))
		: canonicalPeerIp(
				(request as Request & { cf?: { clientIp?: unknown } }).cf?.clientIp,
			);
	if (clientIp) {
		headers["X-Ploy-Client-Ip"] = clientIp;
	}
	return headers;
}

/**
 * `authProxyHeaders` as the `/_ploy/auth/*` proxy calls it: X-Real-IP is
 * trusted exactly when this worker has a `PLOY_CLIENT_IP_HEADER` binding.
 */
export function authProxyHeadersForEnv(
	request: Request,
	env: { PLOY_CLIENT_IP_HEADER?: string },
	context: { requestId: string; attemptId: string; publicOrigin: string },
): Record<string, string> {
	return authProxyHeaders(request, {
		...context,
		trustedClientIpHeader: getTrustedClientIpHeader(env) !== null,
	});
}

/**
 * The visitor IP for web analytics: the runtime's socket peer, or the
 * `X-Real-IP` of a peer inside WEB_ANALYTICS_TRUSTED_PROXY_CIDRS (the ingress
 * overwrites that header). A malformed range list trusts no proxy and counts
 * nothing, rather than guessing.
 */
function webAnalyticsClientIp(
	request: Request,
	env: Pick<Env, "WEB_ANALYTICS_TRUSTED_PROXY_CIDRS">,
): string | undefined {
	let trustedProxies: ReturnType<typeof parseCidrList>;
	try {
		trustedProxies = parseCidrList(env.WEB_ANALYTICS_TRUSTED_PROXY_CIDRS);
	} catch {
		return undefined;
	}
	return (
		resolveTrustedClientIp(
			(request as Request & { cf?: { clientIp?: unknown } }).cf?.clientIp,
			request.headers.get("X-Real-IP"),
			trustedProxies,
		) ?? undefined
	);
}

async function cachedBuildManifest(
	env: Env,
	projectId: string,
	deploymentId: string,
	mode: AssetReadMode,
): Promise<BuildManifest | null> {
	const { manifest } = await env.memoryCache.read<CachedBuildManifest>(
		`build-manifest:${mode}:${deploymentId}`,
		async () => {
			const manifest = await loadBuildManifest(
				`sites/${projectId}/${deploymentId}/`,
				env,
				mode === "static",
			);
			return {
				value: { manifest },
				expiration:
					Date.now() +
					(manifest ? BUILD_MANIFEST_TTL_MS : MISSING_BUILD_MANIFEST_TTL_MS),
			};
		},
	);
	return manifest;
}

type StaticAssetFallback = { env: Env; projectId: string } & NonNullable<
	ResolvedDeployment["staticAssetFallback"]
>;

// Dynamic builds have a module pack and may run auth before their assets.
// Only accept platform-indexed static output on both sides of the lookup.
function isStaticAssetManifest(
	manifest: BuildManifest | null,
): manifest is BuildManifest {
	return (
		manifest?.version === 1 &&
		manifest.modulePack === undefined &&
		manifest.mainModule === undefined &&
		!!manifest.assets?.index &&
		manifest.assets.binding === undefined &&
		manifest.assets.runWorkerFirst === undefined
	);
}

async function servePreviousStaticAsset(
	s3Client: Pick<S3mini, "getObject" | "getObjectResponse">,
	{ env, projectId, deploymentId }: StaticAssetFallback,
	pathname: string,
	request: Request,
): Promise<Response | null> {
	const previous = await cachedBuildManifest(
		env,
		projectId,
		deploymentId,
		"static",
	);
	if (!isStaticAssetManifest(previous)) {
		return null;
	}
	const previousDir = `sites/${projectId}/${deploymentId}/`;
	const index = await getAssetIndex(
		s3Client,
		previousDir,
		previous,
		"throw",
		"static",
	);
	if (!index) {
		return null;
	}
	const response = await serveStoredAsset(
		s3Client,
		previousDir,
		pathname,
		request,
		"static",
		200,
		index,
	);
	// A cache must not extend the skew window or bypass host protection.
	response?.headers.set("Cache-Control", "private, no-store");
	return response;
}

function assetReadFailure(error: unknown): Response {
	report("error", "[handler] Asset storage read failed", error);
	// Only a confirmed miss may fall through to a different file or deployment.
	return new Response(null, {
		status: 503,
		headers: { "Cache-Control": "private, no-store" },
	});
}

// Match hex fingerprints and the eight-character base64url tokens used by Vite.
function isStaticChunkRequest(request: Request, pathname: string): boolean {
	if (
		request.headers.get("Sec-Fetch-Mode") === "navigate" ||
		request.headers.get("Sec-Fetch-Dest") === "document" ||
		request.headers.get("Accept")?.includes("text/html") ||
		request.headers.has("Service-Worker") ||
		hasDotSegment(pathname)
	) {
		return false;
	}
	const file = pathname.slice(pathname.lastIndexOf("/") + 1);
	return /(?:^|[.-])(?:[a-fA-F0-9]{8,64}|(?=[\w-]{0,7}[A-Z0-9])[\w-]{8})(?:\.chunk)?\.(?:js|mjs|css|wasm|woff2?|ttf|otf|png|jpe?g|avif|gif|webp|svg)$/.test(
		file,
	);
}

export function resolvePublicProtocol(env: {
	PUBLIC_PROTOCOL?: string;
	NODE_ENV?: string;
}): "http" | "https" {
	const configured = env.PUBLIC_PROTOCOL?.trim().toLowerCase();
	if (configured === "https" || configured === "http") {
		return configured;
	}
	return env.NODE_ENV === "production" ? "https" : "http";
}

interface CachedDeployment {
	deployment: ResolvedDeployment | null;
}

interface DeploymentFallbackEntry {
	deployment: ResolvedDeployment | null;
	expiresAt: number;
}

const MAX_DEPLOYMENT_FALLBACK_ENTRIES = 10_000;
const deploymentFallbackCache = new Map<string, DeploymentFallbackEntry>();

function getDeploymentFallback(host: string): {
	hit: boolean;
	deployment: ResolvedDeployment | null;
} {
	const now = Date.now();
	const cached = deploymentFallbackCache.get(host);
	if (!cached) {
		return { hit: false, deployment: null };
	}
	if (cached.expiresAt <= now) {
		deploymentFallbackCache.delete(host);
		return { hit: false, deployment: null };
	}
	deploymentFallbackCache.delete(host);
	deploymentFallbackCache.set(host, cached);

	return { hit: true, deployment: cached.deployment };
}

function setDeploymentFallback(
	host: string,
	deployment: ResolvedDeployment | null,
	maxAgeMs: number,
): void {
	const now = Date.now();
	for (const [key, entry] of deploymentFallbackCache) {
		if (entry.expiresAt > now) {
			continue;
		}
		deploymentFallbackCache.delete(key);
	}

	deploymentFallbackCache.delete(host);
	deploymentFallbackCache.set(host, {
		deployment,
		expiresAt: now + maxAgeMs,
	});

	while (deploymentFallbackCache.size > MAX_DEPLOYMENT_FALLBACK_ENTRIES) {
		const oldestKey = deploymentFallbackCache.keys().next().value;
		if (!oldestKey) {
			return;
		}
		deploymentFallbackCache.delete(oldestKey);
	}
}

// A deployment's files are written once, before it can serve traffic, and a
// redeploy gets a new deployment id, so a loaded manifest never goes stale.
const BUILD_MANIFEST_TTL_MS = 6 * 60 * 60 * 1000;
// A null result is either a deployment without a manifest or a failed read.
const MISSING_BUILD_MANIFEST_TTL_MS = 5_000;

interface CachedBuildManifest {
	manifest: BuildManifest | null;
}

interface WorkerConfig {
	compatibilityDate: string;
	compatibilityFlags: string[];
	mainModule: string;
	modules: LoadModulesResult["modules"];
	env: Record<string, unknown>;
	globalOutbound: Fetcher;
	// Enforced by Ploy's workerd build; upstream workerd ignores it.
	limits?: { startupCpuMs?: number };
}

interface HandlerContext {
	exports: {
		PloyScopedService: (options: { props: ScopedServiceProps }) => Fetcher;
		PloyAiTokenService: (options: { props: AiTokenServiceProps }) => Fetcher;
		PloyAnonymousOutbound: (options: {
			props: AnonymousOutboundProps;
		}) => Fetcher;
		PloyDeploymentService: (options: {
			props: DeploymentServiceProps;
		}) => Fetcher;
	};
	props?:
		| ScopedServiceProps
		| DeploymentServiceProps
		| AiTokenServiceProps
		| AnonymousOutboundProps;
	waitUntil?: (promise: Promise<void>) => void;
}

interface Worker {
	getEntrypoint: (
		name?: string,
		options?: { limits?: { cpuMs?: number } },
	) => {
		fetch: (request: Request) => Promise<Response>;
	};
}

interface AssetResponse {
	body: ReadableStream<Uint8Array> | null;
	contentEncoding?: string;
}

async function fetchAssetFromS3(
	s3Client: Pick<S3mini, "getObjectResponse">,
	assetPath: string,
	mode: AssetReadMode,
): Promise<AssetResponse | Response | null> {
	// Request paths are percent-decoded, so `%2F..%2F` can smuggle dot
	// segments past URL normalization into the key.
	if (hasDotSegment(assetPath)) {
		return null;
	}
	try {
		const response = await s3Client.getObjectResponse(assetPath);
		if (!response) {
			return null;
		}
		if (!response.ok) {
			await response.body?.cancel();
			if (response.status === 404) {
				return null;
			}
			throw new Error(`Storage returned ${String(response.status)}`);
		}
		// Stream the stored bytes instead of buffering them. Assets are uploaded
		// gzipped; buffering decodes them and workerd re-gzips them on the way out,
		// both on the single isolate thread. A streamed body keeps its encoding.
		const contentEncoding = response.headers.get("content-encoding");
		return {
			body: response.body,
			contentEncoding: contentEncoding ?? undefined,
		};
	} catch (error) {
		// Only a recorded static deployment depends on this object. For a
		// worker or legacy site this is a probe before the next candidate.
		if (mode === "static") {
			return assetReadFailure(error);
		}
		report("error", "[handler] Asset storage probe failed", error);
		return null;
	}
}

function assetResponseHeaders(filePath: string, etag?: string): Headers {
	const headers = new Headers({
		"Content-Type": getAssetContentType(filePath),
		"Cache-Control": getAssetCacheControl(filePath),
		Vary: "Accept-Encoding",
	});
	if (etag) {
		headers.set("ETag", etag);
	}
	return headers;
}

function buildAssetResponse(
	asset: AssetResponse,
	filePath: string,
	status = 200,
	request?: Request,
	etag?: string,
): Response {
	const headers = assetResponseHeaders(filePath, etag);
	if (status === 304) {
		return new Response(null, { status, headers });
	}
	// Storage fetch bodies are decoded by workerd; keeping the encoding header
	// lets workerd pass through gzip, removing it serves the identity variant.
	if (
		asset.contentEncoding &&
		(!request || acceptsGzip(request.headers.get("Accept-Encoding")))
	) {
		headers.set("Content-Encoding", asset.contentEncoding);
	}
	return new Response(request?.method === "HEAD" ? null : asset.body, {
		status,
		headers,
	});
}

function shouldTreatAsNavigationRequest(
	request: Request,
	pathname: string,
): boolean {
	if (!(request.method === "GET" || request.method === "HEAD")) {
		return false;
	}

	if (pathname.includes(".") && !pathname.endsWith("/")) {
		return false;
	}

	const accept = request.headers.get("Accept") ?? "";
	const secFetchMode = request.headers.get("Sec-Fetch-Mode") ?? "";
	const secFetchDest = request.headers.get("Sec-Fetch-Dest") ?? "";

	return (
		pathname === "/" ||
		accept.includes("text/html") ||
		secFetchMode === "navigate" ||
		secFetchDest === "document"
	);
}

function matchWorkerFirstPattern(pathname: string, pattern: string): boolean {
	const [prefix = "", ...rest] = pattern.split("*");
	const suffix = rest.pop();
	if (suffix === undefined) {
		return pathname === pattern;
	}
	if (!pathname.startsWith(prefix) || !pathname.endsWith(suffix)) {
		return false;
	}
	let position = prefix.length;
	for (const part of rest) {
		const index = pathname.indexOf(part, position);
		if (index === -1) {
			return false;
		}
		position = index + part.length;
	}
	return position <= pathname.length - suffix.length;
}

export function shouldRunWorkerFirst(
	pathname: string,
	runWorkerFirst: boolean | string[] | undefined,
): boolean {
	if (runWorkerFirst === true) {
		return true;
	}

	if (!Array.isArray(runWorkerFirst)) {
		return false;
	}

	let shouldRunFirst = false;

	for (const pattern of runWorkerFirst) {
		const isExclusion = pattern.startsWith("!/");
		const matcher = isExclusion ? pattern.slice(1) : pattern;
		if (!matchWorkerFirstPattern(pathname, matcher)) {
			continue;
		}

		shouldRunFirst = !isExclusion;
	}

	return shouldRunFirst;
}

export function shouldUseLegacyAssetFallback(
	manifest: BuildManifest | null,
	pathname: string,
): boolean {
	const hasExtension = pathname.includes(".") && !pathname.endsWith("/");

	return !manifest?.assets && (pathname.startsWith("/_next/") || hasExtension);
}

function getNearestNotFoundCandidates(pathname: string): string[] {
	const normalizedPath = pathname.replace(/\/+$/, "") || "/";
	const rawSegments = normalizedPath.split("/").filter(Boolean);
	const directorySegments =
		normalizedPath === "/" || pathname.endsWith("/")
			? rawSegments
			: rawSegments.slice(0, -1);
	const candidates: string[] = [];

	for (let index = directorySegments.length; index >= 0; index -= 1) {
		const currentSegments = directorySegments.slice(0, index);
		candidates.push(
			currentSegments.length > 0
				? `/${currentSegments.join("/")}/404.html`
				: "/404.html",
		);
	}

	return [...new Set(candidates)];
}

export async function tryServeDynamicAsset(
	s3Client: Pick<S3mini, "getObject" | "getObjectResponse">,
	fsDir: string,
	pathname: string,
	request: Request,
	manifest: BuildManifest,
	{
		mode = "dynamic",
		rawStorage,
		staticFallback,
	}: {
		mode?: AssetReadMode;
		rawStorage?: () => S3Client;
		staticFallback?: StaticAssetFallback;
	} = {},
): Promise<Response | null> {
	const staticSite = mode === "static";
	const readOnly = request.method === "GET" || request.method === "HEAD";
	if (!staticSite && !readOnly) {
		return null;
	}
	// Fetch-cache keys are extensionless exact objects, never HTML/SPA fallbacks.
	if (isPrivateNextJsCachePath(pathname)) {
		const assetKey = assetObjectKey(fsDir, pathname);
		const asset = assetKey
			? await fetchAssetFromS3(s3Client, assetKey, mode)
			: null;
		if (!asset || asset instanceof Response) {
			return asset;
		}
		return buildAssetResponse(asset, pathname, 200, request);
	}
	const hasExtension = pathname.includes(".") && !pathname.endsWith("/");
	const fallback =
		staticSite &&
		staticFallback &&
		staticFallback.expiresAt > Date.now() &&
		isStaticChunkRequest(request, pathname) &&
		isStaticAssetManifest(manifest)
			? staticFallback
			: undefined;
	let indexFailure: Response | null = null;
	const assetIndex = readOnly
		? await getAssetIndex(
				s3Client,
				fsDir,
				manifest,
				fallback ? "throw" : "probe",
				mode,
			).catch((error: unknown) => {
				indexFailure = assetReadFailure(error);
				return null;
			})
		: null;
	const fetchAsset = async (
		filePath: string,
		status = 200,
	): Promise<Response | null> => {
		const current = await serveStoredAsset(
			s3Client,
			fsDir,
			filePath,
			request,
			mode,
			status,
			assetIndex,
			staticSite &&
				status === 200 &&
				isRawStaticAsset(filePath, manifest.assets?.encoding)
				? rawStorage?.()
				: undefined,
		);
		// The index is optional for reading current bytes, but a miss cannot
		// safely fall back to another deployment if the index read failed.
		return current ?? indexFailure;
	};

	if (staticSite) {
		if (!assetObjectKey(fsDir, pathname)) {
			return null;
		}
		const response = await serveStaticSite(
			request,
			pathname,
			manifest.assets ?? {},
			fetchAsset,
			assetIndex !== null,
		);
		// Only a confirmed miss may cross builds. A failed storage read for an
		// existing file must never return different bytes under the same URL.
		if (
			response.status === 404 &&
			fallback &&
			fallback.expiresAt > Date.now() &&
			assetIndex &&
			!assetIndex.has(pathname)
		) {
			const previous = await servePreviousStaticAsset(
				s3Client,
				fallback,
				pathname,
				request,
			).catch((error: unknown) => {
				// A legacy worker manifest without assets is ineligible, not a read failure.
				return error instanceof InvalidStaticManifestError
					? null
					: assetReadFailure(error);
			});
			if (previous) {
				await response.body?.cancel();
				return applyStaticHeaders(previous, pathname, manifest.assets ?? {});
			}
		}
		return response;
	}
	// Older internal versions and NULL-kind builds provide no evidence that
	// a deployment is static. Retain the pre-staging lookup for those hosts.
	const legacy = mode === "legacy-static";
	const assetCandidates =
		manifest.assets?.htmlHandling === "none" || hasExtension
			? [pathname]
			: [
					...(legacy || pathname.endsWith("/") ? [] : [`${pathname}.html`]),
					pathname.endsWith("/")
						? `${pathname}index.html`
						: `${pathname}/index.html`,
				];

	for (const filePath of assetCandidates) {
		const asset = await fetchAsset(filePath);
		if (asset) {
			return asset;
		}
	}

	if (
		legacy
			? !hasExtension
			: manifest.assets?.notFoundHandling === "single-page-application" &&
				shouldTreatAsNavigationRequest(request, pathname)
	) {
		const fallbackAsset = await fetchAsset("/index.html");
		if (fallbackAsset) {
			return fallbackAsset;
		}
	}

	if (manifest.assets?.notFoundHandling === "404-page") {
		for (const filePath of getNearestNotFoundCandidates(pathname)) {
			const notFoundAsset = await fetchAsset(filePath, 404);
			if (notFoundAsset) {
				return notFoundAsset;
			}
		}
	}

	return null;
}

export interface WrapperConfig {
	workerKey: string;
	projectId: string;
	deploymentId: string;
	organizationId: string;
	hasAI: boolean;
	databaseBindings: DatabaseBinding[];
	queueBindings: QueueBinding[];
	cacheBindings: CacheBinding[];
	stateBindings: StateBinding[];
	fsBindings: FsBinding[];
	/** Give File Storage get() a string body, as before binary support. */
	fsStringBody?: boolean;
	workflowBindings: WorkflowBinding[];
	timerBindings: TimerBinding[];
	sandboxBindings: SandboxBinding[];
	serviceBindings: ServiceBinding[];
	/** Declared service bindings without a target; their calls answer 503. */
	unavailableServiceBindings?: string[];
	authBinding?: {
		databaseId: string;
	};
	emailBinding?: {
		bindingName: string | null;
	};
	/** Key for the handlers.js module if present (for Next.js queue/workflow handlers) */
	handlersKey?: string;
	/** Binding name to expose Cloudflare static assets inside the worker */
	assetsBinding?: string;
	/** Environment variables to inject into process.env at module scope */
	environmentVariables?: Record<string, string>;
	/**
	 * Protocol the platform edge serves deployments on. When "https", user code
	 * sees an https:// request URL even though workerd is reached over plain HTTP.
	 */
	publicProtocol?: "http" | "https";
	/**
	 * The deployment opted into the Next.js ISR cache: the wrapper defines the
	 * non-enumerable cache facade over its private bindings.
	 */
	nextjsCache?: boolean;
	/** Log level threshold — console calls below this level become noops */
	logLevel?: "trace" | "debug" | "info" | "warn" | "error";
}

export function generateWrapperCode(config: WrapperConfig): string {
	const imports: string[] = [];
	const initializations: string[] = [];
	const envInjections: string[] = [];
	const brokerEndpoint = (
		resourceType: string,
		resourceId: string,
		resourceName: string,
	) =>
		JSON.stringify(
			`http://broker${brokerRuntimePath(config.organizationId, config.projectId, config.deploymentId, resourceType, resourceId, resourceName)}`,
		);

	// Always import context runtime for getPloyContext() support
	imports.push(
		'import { runWithPloyContext, runWithWorkflowLogContext, withDiagnosticContext } from "./__ploy_runtime/context-runtime.js";',
	);

	// DB bindings
	if (config.databaseBindings.length > 0) {
		imports.push(
			'import { initializeDB } from "./__ploy_runtime/db-runtime.js";',
		);
		for (const b of config.databaseBindings) {
			initializations.push(
				`const __PLOY_DB_${String(b.bindingName)} = initializeDB(withDiagnosticContext(platformEnv.__ployDb, request), ${JSON.stringify(`http://db${databaseRuntimePath(config.organizationId, b.databaseId)}`)}, request.headers.get("X-Request-Id"), request.headers.get("X-Trace-Id"));`,
			);
			envInjections.push(
				`userEnv.${b.bindingName} = __PLOY_DB_${b.bindingName};`,
			);
		}
	}

	// Queue bindings
	if (config.queueBindings.length > 0) {
		imports.push(
			'import { initializeQueue } from "./__ploy_runtime/queue-runtime.js";',
		);
		for (const b of config.queueBindings) {
			initializations.push(
				`const __PLOY_QUEUE_${b.bindingName} = initializeQueue(withDiagnosticContext(platformEnv.__ployBroker, request), ${brokerEndpoint("queue", b.queueId, b.queueName)}, runtimeHost);`,
			);
			envInjections.push(
				`userEnv.${b.bindingName} = __PLOY_QUEUE_${b.bindingName};`,
			);
		}
	}

	// Cache bindings
	if (config.cacheBindings.length > 0) {
		imports.push(
			'import { initializeCache, runAsDelivery } from "./__ploy_runtime/cache-runtime.js";',
		);
		for (const b of config.cacheBindings) {
			initializations.push(
				`const __PLOY_CACHE_${b.bindingName} = initializeCache(withDiagnosticContext(platformEnv.__ployBroker, request), ${brokerEndpoint("cache", b.cacheId, b.cacheName)});`,
			);
			envInjections.push(
				`userEnv.${b.bindingName} = __PLOY_CACHE_${b.bindingName};`,
			);
		}
	}

	// State bindings
	if (config.stateBindings.length > 0) {
		imports.push(
			'import { initializeState } from "./__ploy_runtime/state-runtime.js";',
		);
		for (const b of config.stateBindings) {
			initializations.push(
				`const __PLOY_STATE_${b.bindingName} = initializeState(withDiagnosticContext(platformEnv.__ployBroker, request), ${brokerEndpoint("state", b.stateId, b.stateName)});`,
			);
			envInjections.push(
				`userEnv.${b.bindingName} = __PLOY_STATE_${b.bindingName};`,
			);
		}
	}

	// File storage bindings
	if (config.fsBindings.length > 0) {
		imports.push(
			'import { initializeFileStorage } from "./__ploy_runtime/fs-runtime.js";',
		);
		const fsOptions = `{ stringBody: ${config.fsStringBody === true}, origin: ${JSON.stringify(`${config.publicProtocol ?? "https"}://`)} + runtimeHost }`;
		for (const b of config.fsBindings) {
			initializations.push(
				`const __PLOY_FS_${b.bindingName} = initializeFileStorage(withDiagnosticContext(platformEnv.__ployFs, request), ${JSON.stringify(`http://fs${fsRuntimePath(b.fsId)}`)}, ${fsOptions});`,
			);
			envInjections.push(
				`userEnv.${b.bindingName} = __PLOY_FS_${b.bindingName};`,
			);
		}
	}

	// Workflow bindings
	if (config.workflowBindings.length > 0) {
		imports.push(
			'import { initializeWorkflow, executeWorkflow } from "./__ploy_runtime/workflow-runtime.js";',
		);
		for (const b of config.workflowBindings) {
			initializations.push(
				`const __PLOY_WORKFLOW_${b.bindingName} = initializeWorkflow(withDiagnosticContext(platformEnv.__ployBroker, request), ${brokerEndpoint("workflow", b.workflowId, b.workflowName)}, runtimeHost);`,
			);
			envInjections.push(
				`userEnv.${b.bindingName} = __PLOY_WORKFLOW_${b.bindingName};`,
			);
		}
	}

	// Timer bindings
	if (config.timerBindings.length > 0) {
		imports.push(
			'import { initializeTimer } from "./__ploy_runtime/timer-runtime.js";',
		);
		for (const b of config.timerBindings) {
			initializations.push(
				`const __PLOY_TIMER_${b.bindingName} = initializeTimer(withDiagnosticContext(platformEnv.__ployBroker, request), ${brokerEndpoint("timer", b.timerId, b.timerName)}, runtimeHost);`,
			);
			envInjections.push(
				`userEnv.${b.bindingName} = __PLOY_TIMER_${b.bindingName};`,
			);
		}
	}

	// Auth binding
	if (config.authBinding) {
		imports.push(
			'import { initializeAuth } from "./__ploy_runtime/auth-runtime.js";',
		);
		initializations.push(
			`const __PLOY_AUTH = initializeAuth(withDiagnosticContext(platformEnv.__ployInternal, request), ${JSON.stringify(`http://internal${authRuntimePath(config.projectId, config.deploymentId)}`)}, ${JSON.stringify(`${config.publicProtocol ?? "https"}://`)} + runtimeHost);`,
		);
		envInjections.push("userEnv.PLOY_AUTH = __PLOY_AUTH;");
	}

	// Ploy Email: the facade's endpoint is pinned to this deployment, and the
	// scoped internal service only accepts paths below it.
	const emailEndpoint = JSON.stringify(
		`http://internal${emailRuntimePath(config.projectId, config.deploymentId)}`,
	);
	if (config.emailBinding) {
		imports.push(
			'import { initializeEmail, createInboundEmail } from "./__ploy_runtime/email-runtime.js";',
		);
	}
	if (config.emailBinding?.bindingName) {
		envInjections.push(
			`userEnv[${JSON.stringify(config.emailBinding.bindingName)}] = initializeEmail(withDiagnosticContext(platformEnv.__ployInternal, request), ${emailEndpoint});`,
		);
	}

	if (config.assetsBinding) {
		envInjections.push(
			`userEnv.${config.assetsBinding} = __ployAssets(withDiagnosticContext(platformEnv.__ployPrimary, request), request.url, runtimeHost, ${JSON.stringify(config.deploymentId)});`,
		);
	}

	if (config.hasAI) {
		// The credential module comes before the user module so its fetch
		// wrapper is in place before module-scope code captures fetch.
		imports.push(
			'import { bindAiTokenService, currentAiToken } from "./__ploy_runtime/ai-credential.js";',
			'import { initializeAI } from "./__ploy_runtime/ai-runtime.js";',
		);
		envInjections.push(
			"bindAiTokenService(platformEnv.__ployAiToken);",
			"const __ployAiToken = await currentAiToken();",
			'userEnv.AI = initializeAI(withDiagnosticContext(platformEnv.__ployAi, request), "http://ai/v1", __ployAiToken);',
			'userEnv.PLOY_AI_URL = "http://ai/v1";',
			"userEnv.PLOY_AI_TOKEN = __ployAiToken;",
		);
	}

	// Sandbox namespace bindings call the service through a private loopback
	// binding, which attaches a freshly signed scope token to every call.
	if (config.sandboxBindings.length > 0) {
		imports.push(
			'import { initializeSandbox } from "./__ploy_runtime/sandbox-runtime.js";',
			'import { sandboxCapabilities } from "./__ploy_runtime/sandbox-capabilities.js";',
		);
		const scopeLiteral = JSON.stringify({
			organizationId: config.organizationId,
			projectId: config.projectId,
			deploymentId: config.deploymentId,
		});
		envInjections.push(
			'const __ploySandboxCapabilities = await sandboxCapabilities(withDiagnosticContext(platformEnv.__ploySandbox, request), ctx, request.headers.get("X-Ploy-Cron-Trigger") === "true");',
		);
		for (const b of config.sandboxBindings) {
			envInjections.push(
				`userEnv.${b.bindingName} = initializeSandbox(${JSON.stringify(
					b.bindingName,
				)}, withDiagnosticContext(platformEnv.__ploySandbox, request), "http://sandbox/", { ...${scopeLiteral}, capabilities: __ploySandboxCapabilities });`,
			);
		}
	}

	// Service bindings reach another deployment of the same organization through
	// a private per-binding fetcher the handler pins to that deployment. Only
	// the facade is exposed on the user env.
	// The call is a request of its own, so only the caller's trace context is
	// carried over, never its request or attempt ID.
	// The facade gets the headers alone, see ployContext below.
	const unavailableServiceBindings = config.unavailableServiceBindings ?? [];
	if (
		config.serviceBindings.length > 0 ||
		unavailableServiceBindings.length > 0
	) {
		imports.push(
			'import { initializeService } from "./__ploy_runtime/service-runtime.js";',
		);
		for (const b of config.serviceBindings) {
			envInjections.push(
				`userEnv.${b.bindingName} = initializeService(platformEnv.__ployService_${b.bindingName}, ${JSON.stringify(
					`http://${b.targetHost}/`,
				)}, { context: { headers: request.headers } });`,
			);
		}
		for (const bindingName of unavailableServiceBindings) {
			envInjections.push(
				`userEnv.${bindingName} = initializeService(undefined, null, { name: ${JSON.stringify(bindingName)} });`,
			);
		}
	}

	// Next.js ISR cache: one facade over the private broker cache and self
	// bindings, defined non-enumerable so env enumeration (e.g. OpenNext's
	// process.env population) never sees it. Absent unless the deployment
	// opted in, so every other wrapper is unchanged.
	// The observer records what the cache served for the x-ploy-cache and age
	// headers. WORKER_SELF_REFERENCE serves Pages Router res.revalidate over
	// the same facade: HEAD revalidations of this deployment only. A tag write
	// of the request that did not take effect turns the response into a 503.
	if (config.nextjsCache) {
		imports.push(
			'import { applyNextjsCacheHeaders, createNextjsCacheObserver, createWorkerSelfReference, initializeNextjsCache, settleNextjsCacheRevalidations } from "./__ploy_runtime/nextjs-cache-runtime.js";',
		);
		envInjections.push(
			"const __ployNextCacheObserver = createNextjsCacheObserver();",
			`const __ployNextCacheFacade = initializeNextjsCache(withDiagnosticContext(platformEnv.__ployNextCache, request), ${JSON.stringify(
				`http://broker${nextjsCacheRuntimePath(config.organizationId, config.projectId, config.deploymentId)}`,
			)}, platformEnv.__ployNextSelf, { observe: __ployNextCacheObserver.observe });`,
			`Object.defineProperty(userEnv, ${JSON.stringify(NEXTJS_CACHE_FACADE_NAME)}, { value: __ployNextCacheFacade, enumerable: false, writable: false, configurable: false });`,
			'Object.defineProperty(userEnv, "WORKER_SELF_REFERENCE", { value: createWorkerSelfReference(__ployNextCacheFacade), enumerable: false, writable: false, configurable: false });',
			"const __ployNextCacheHandlerContext = { env: userEnv, cf: undefined, ctx };",
		);
	}
	const userFetch = config.nextjsCache
		? "applyNextjsCacheHeaders(await settleNextjsCacheRevalidations(await userWorkerModule.fetch(userRequest, userEnv, ctx), __ployNextCacheObserver), userRequest, __ployNextCacheObserver)"
		: "await userWorkerModule.fetch(userRequest, userEnv, ctx)";
	// Under isr, cron, queue, workflow and timer handlers run inside the Ploy
	// context like fetch, so @meetploy/nextjs revalidateTag/revalidatePath
	// find the cache facade without an env argument. Every other wrapper
	// calls them exactly as before.
	const inPloyContext = (call: string) =>
		config.nextjsCache
			? `runWithPloyContext(__ployNextCacheHandlerContext, () => ${call})`
			: call;

	// Cache calls of a delivery wait longer than those of a request (see
	// cache-runtime-code.ts). Only the platform's own dispatchers reach the
	// trusted internal path, so no outside request can ask for it.
	const asDelivery = (call: string) =>
		config.cacheBindings.length > 0
			? `(trustedInternal ? runAsDelivery(() => ${call}) : ${call})`
			: call;

	// Determine which module has queue/workflow handlers
	// For Next.js apps with a separate handlers.js, use that; otherwise use the main worker module
	const handlerSource = config.handlersKey
		? "ployHandlers"
		: "userWorkerModule";

	// The scheduled handler may live on either module: handlers.js for Next.js
	// apps, or the worker module itself. Prefer handlers.js, fall back to the
	// worker module so combos that export `scheduled` from their worker entry
	// still receive cron triggers.
	const scheduledSource = config.handlersKey
		? '(ployHandlers && typeof ployHandlers.scheduled === "function" ? ployHandlers : userWorkerModule)'
		: "userWorkerModule";

	// Received email, delivered by the platform's email-inbound job on the
	// trusted internal path. Like cron triggers it never falls through to the
	// fetch handler.
	const emailSource = config.handlersKey
		? '(ployHandlers && typeof ployHandlers.email === "function" ? ployHandlers : userWorkerModule)'
		: "userWorkerModule";
	const noEmailHandlerResponse = `new Response(JSON.stringify({ success: false, code: "no_email_handler", error: "No email handler found in this deployment. Export an email(message, env, ctx) handler to receive email." }), {
				status: 501,
				headers: { "Content-Type": "application/json" },
			})`;
	const emailTriggerHandler = `
		if (trustedInternal && request.headers.get("X-Ploy-Email-Trigger") === "true") {${
			config.emailBinding
				? `
			const emailHandlerModule = ${emailSource};
			if (!emailHandlerModule || typeof emailHandlerModule.email !== "function") {
				return ${noEmailHandlerResponse};
			}
			const inbound = await createInboundEmail(request, withDiagnosticContext(platformEnv.__ployInternal, request), ${emailEndpoint});
			try {
				await ${asDelivery("emailHandlerModule.email(inbound.message, userEnv, ctx)")};
				return new Response(JSON.stringify(inbound.result()), {
					headers: { "Content-Type": "application/json" },
				});
			} catch (error) {
				if (isServiceUnavailableError(error)) {
					return createServiceUnavailableResponse(error, request);
				}
				return new Response(JSON.stringify({ success: false, code: inbound.errorCode(error), error: formatErrorForStorage(error) }), {
					status: 500,
					headers: { "Content-Type": "application/json" },
				});
			}`
				: `
			return ${noEmailHandlerResponse};`
		}
		}`;

	// Ploy Auth hooks, called by the internal service on the trusted internal
	// path while it serves an auth request for this deployment. A user waits for
	// a before hook, so its cache calls are those of a request.
	const authHookCall = `__ployRunAuthHook(${
		config.handlersKey
			? "(ployHandlers && ployHandlers.auth ? ployHandlers : userWorkerModule)"
			: "userWorkerModule"
	}, request, userEnv, ctx)`;
	const authHookHandler = config.authBinding
		? `
		if (trustedInternal && request.headers.get(${JSON.stringify(AUTH_HOOK_HEADER)})) {
			const __ployRunAuthHook = ${runAuthHook.toString()};
			if (${JSON.stringify(AUTH_BEFORE_HOOKS)}.includes(request.headers.get(${JSON.stringify(AUTH_HOOK_HEADER)}))) {
				return await ${authHookCall};
			}
			return await ${asDelivery(authHookCall)};
		}`
		: "";

	// Build queue message delivery handler if there are queue bindings
	const queueMessageHandler =
		config.queueBindings.length > 0
			? `
		// Handle internal queue message delivery requests
		const queueMessageId = request.headers.get("X-Ploy-Queue-Message");
		const queueName = request.headers.get("X-Ploy-Queue-Name");
		if (queueMessageId && queueName && ${handlerSource}.message) {
			const __ployQueueMessageFailureBody = ${queueMessageFailureBody.toString()};
			try {
				const body = await request.json();
				const event = {
					id: queueMessageId,
					queueName: queueName,
					payload: body.payload,
					attempt: body.attempt || 1,
					timestamp: new Date(body.timestamp || Date.now()),
				};
				const __ployQueueResult = await ${asDelivery(inPloyContext(`${handlerSource}.message(event, userEnv, ctx)`))};
				const __ployQueueFailure = __ployQueueMessageFailureBody(__ployQueueResult, false);
				if (__ployQueueFailure) {
					return new Response(JSON.stringify(__ployQueueFailure), {
						status: 500,
						headers: { "Content-Type": "application/json" },
					});
				}
				return new Response(JSON.stringify({ success: true }), {
					headers: { "Content-Type": "application/json" },
				});
			} catch (error) {
				if (isServiceUnavailableError(error)) {
					return createServiceUnavailableResponse(error, request);
				}
				const __ployQueueFailure = __ployQueueMessageFailureBody(error, true);
				return new Response(JSON.stringify(__ployQueueFailure || { success: false, error: formatErrorForStorage(error) }), {
					status: 500,
					headers: { "Content-Type": "application/json" },
				});
			}
		}`
			: "";

	// Build workflow execution handler if there are workflow bindings
	const workflowExecutionHandler =
		config.workflowBindings.length > 0
			? `
		// Handle internal workflow execution requests
		const workflowExecutionId = request.headers.get("X-Ploy-Workflow-Execute");
		const workflowName = request.headers.get("X-Ploy-Workflow-Name");
		if (workflowExecutionId && workflowName && ${handlerSource}.workflows) {
			const workflowEntry = ${handlerSource}.workflows[workflowName];
			const workflowFn = workflowEntry?.handler;
			const onErrorFn = typeof workflowEntry?.onError === "function"
				? workflowEntry.onError
				: undefined;
			if (typeof workflowFn !== "function") {
				return new Response(JSON.stringify({ success: false, error: "Invalid workflow definition for: " + workflowName + ". Expected { handler: Function, onError?: Function }." }), {
					status: 400,
					headers: { "Content-Type": "application/json" },
				});
			}
			try {
				const body = await request.json();
				const input = body.input;
				const workflowEndpoint = ${brokerEndpoint("workflow", "__runtime__", "__runtime__")}.replace("__runtime__/__runtime__", encodeURIComponent(request.headers.get("X-Ploy-Workflow-Id") || "") + "/" + encodeURIComponent(workflowName));
				const resume = { suspendable: body.suspendable === true, completedSteps: body.completedSteps };
				const output = await ${asDelivery(inPloyContext(`executeWorkflow(workflowExecutionId, workflowFn, input, userEnv, withDiagnosticContext(platformEnv.__ployBroker, request), workflowEndpoint, undefined, onErrorFn, resume, request.headers.get("${WORKFLOW_DISPATCH_HEADER}"))`))};
				if (output && output[Symbol.for("ploy.workflow.suspended")]) {
					return new Response(JSON.stringify({ success: true, suspended: true, resumeAt: output.resumeAt }), {
						headers: { "Content-Type": "application/json" },
					});
				}
				return new Response(JSON.stringify({ success: true, output }), {
					headers: { "Content-Type": "application/json" },
				});
			} catch (error) {
				if (error instanceof Error && error.name === "WorkflowAcknowledgementError") {
					return new Response(JSON.stringify({ success: false, acknowledgementPending: true, error: error.message }), {
						status: 202,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (isServiceUnavailableError(error)) {
					return createServiceUnavailableResponse(error, request);
				}
				return new Response(JSON.stringify({ success: false, error: formatErrorForStorage(error) }), {
					status: 500,
					headers: { "Content-Type": "application/json" },
				});
			}
		}`
			: "";

	// Build timer fire handler if there are timer bindings
	const timerFireHandler =
		config.timerBindings.length > 0
			? `
		// Handle internal timer fire requests
		const timerFireHeader = request.headers.get("X-Ploy-Timer-Fire");
		const timerName = request.headers.get("X-Ploy-Timer-Name");
		if (timerFireHeader && ${handlerSource}.timer) {
			try {
				const body = await request.json();
				const event = {
					id: request.headers.get("X-Ploy-Timer-Id") || "",
					scheduledTime: body.scheduledTime,
					payload: body.payload,
					intervalMs: body.intervalMs,
				};
				await ${asDelivery(inPloyContext(`${handlerSource}.timer(event, userEnv, ctx)`))};
				return new Response(JSON.stringify({ success: true }), {
					headers: { "Content-Type": "application/json" },
				});
			} catch (error) {
				if (isServiceUnavailableError(error)) {
					return createServiceUnavailableResponse(error, request);
				}
				return new Response(JSON.stringify({ success: false, error: formatErrorForStorage(error) }), {
					status: 500,
					headers: { "Content-Type": "application/json" },
				});
			}
		}`
			: "";

	// Import handlers module if present (for Next.js apps with separate queue/workflow handlers)
	const handlersImport = config.handlersKey
		? `import ployHandlers from "./${config.handlersKey}";`
		: "";

	// Import env-inject module before user code so process.env.* reads
	// in module scope see the injected values. ESM evaluates imports
	// depth-first, so importing env-inject before the user module
	// guarantees it runs first.
	const hasEnvVarsToInject =
		config.environmentVariables &&
		Object.keys(config.environmentVariables).length > 0;
	const envInjectImport = hasEnvVarsToInject
		? 'import "./__ploy_runtime/env-inject.js";'
		: "";

	return `
import "./__ploy_runtime/worker-console.js";
${imports.join("\n")}
${envInjectImport}
import userWorkerModule from "./${config.workerKey}";
${handlersImport}

${FORMAT_ERROR_JS}

function isServiceUnavailableError(error) {
	return error instanceof Error && error.name === "PloyServiceUnavailableError" && error.status === 503;
}

// TLS is terminated at the platform edge, so workerd always receives plain HTTP
// and every request URL reads http:// no matter how the client connected. When
// the edge is configured for HTTPS, hand user code a request that reflects the
// protocol the client actually used — otherwise absolute URLs derived from
// request.url (redirects, OAuth callbacks, canonical links) are wrong in
// production. Platform-internal hops stay on plain HTTP via
// __ployInternalRequest below.
function __ployRequestWithProtocol(request, protocol, headers) {
	const url = new URL(request.url);
	if (url.protocol === protocol) {
		return headers ? new Request(request, { headers }) : request;
	}
	url.protocol = protocol;
	const requestHeaders = headers || new Headers(request.headers);
	const hasBody = request.method !== "GET" && request.method !== "HEAD";
	return new Request(url.toString(), {
		method: request.method,
		headers: requestHeaders,
		redirect: request.redirect,
		signal: request.signal,
		...(request.cf ? { cf: request.cf } : {}),
		...(hasBody ? { body: request.body, duplex: "half" } : {}),
	});
}

function __ployPublicRequest(request, headers) {
	headers.set("X-Forwarded-Proto", "https");
	return __ployRequestWithProtocol(request, "https:", headers);
}

// Service bindings to platform services speak plain HTTP, so a request handed
// back to one (e.g. env.ASSETS.fetch(request)) must be downgraded again.
function __ployInternalRequest(request) {
	return __ployRequestWithProtocol(request, "http:");
}

// The assets facade. A function of its own, because one created inside the
// fetch handler would keep the handler's request, see ployContext below.
function __ployAssets(service, requestUrl, runtimeHost, deploymentId) {
	return { fetch: async (input, init) => {
		const assetRequest = input instanceof Request
			? new Request(input, init)
			: new Request(new URL(input instanceof URL ? input.toString() : String(input), requestUrl), init);
		const headers = new Headers(assetRequest.headers);
		for (const name of Array.from(headers.keys())) {
			if (name.toLowerCase().startsWith("x-ploy-")) headers.delete(name);
		}
		headers.set("X-Ploy-Asset-Fetch", deploymentId);
		headers.set("X-Ploy-Host", runtimeHost);
		return service.fetch(__ployInternalRequest(new Request(assetRequest, { headers })));
	} };
}

function createServiceUnavailableResponse(error, request) {
	const serviceName = error.serviceName || "internal";
	const message = error.message || (serviceName + " service is temporarily unavailable");
	const accept = request?.headers.get("Accept") || "";
	const prefersJson = accept.includes("application/json") || request?.headers.get("X-Requested-With") === "XMLHttpRequest";
	if (prefersJson) {
		return new Response(JSON.stringify({
			error: message,
			service: serviceName,
		}), {
			status: 503,
			headers: { "Content-Type": "application/json" },
		});
	}
	return new Response(message, {
		status: 503,
		headers: { "Content-Type": "text/plain; charset=utf-8" },
	});
}

function extractPloyTraceId(request) {
	const existingTraceId =
		request.headers.get("X-Trace-Id") ||
		request.headers.get("x-trace-id");
	if (existingTraceId) {
		return existingTraceId;
	}
	const cloudTraceContext =
		request.headers.get("X-Cloud-Trace-Context") ||
		request.headers.get("x-cloud-trace-context");
	if (cloudTraceContext) {
		const slashIndex = cloudTraceContext.indexOf("/");
		const traceId =
			slashIndex === -1
				? cloudTraceContext
				: cloudTraceContext.slice(0, slashIndex);
		if (traceId) {
			return traceId;
		}
	}
	const traceparent = request.headers.get("traceparent");
	if (!traceparent) {
		return crypto.randomUUID().replaceAll("-", "");
	}
	const parts = traceparent.split("-");
	if (parts.length >= 2 && parts[1] && parts[1].length === 32) {
		return parts[1];
	}
	return crypto.randomUUID().replaceAll("-", "");
}

// Invoked only by the build preflight. Loading the worker evaluates every
// module above, including the customer's; this answers without running any of
// the customer's handlers.
export const ${PREFLIGHT_ENTRYPOINT} = {
	async fetch() {
		return new Response(null, { status: 204 });
	}
};

// Next.js parses the router state header of every RSC request before it
// renders, and answers one it cannot parse with a 500 it logs as a server
// error. Browsers never send such a header; scanners probing for Server Action
// bugs do. Those requests are answered 400 here, so they show as client errors
// instead of opening error issues and alerts. The checks mirror Next's own:
// the same size limit, URI-encoded JSON, and the tuple's first two members.
const __PLOY_MAX_ROUTER_STATE_CHARS = 20 * 2000;
function __ployHasMalformedRouterState(request) {
	if (request.headers.get("RSC") !== "1") {
		return false;
	}
	const header = request.headers.get("Next-Router-State-Tree");
	if (header === null) {
		return false;
	}
	if (header.length > __PLOY_MAX_ROUTER_STATE_CHARS) {
		return true;
	}
	let state;
	try {
		state = JSON.parse(decodeURIComponent(header));
	} catch {
		return true;
	}
	return (
		!Array.isArray(state) ||
		(typeof state[0] !== "string" && !Array.isArray(state[0])) ||
		typeof state[1] !== "object" ||
		state[1] === null ||
		Array.isArray(state[1])
	);
}

function ensureTraceRequest(request) {
	if (request.headers.get("X-Trace-Id") || request.headers.get("x-trace-id")) {
		return request;
	}
	const headers = new Headers(request.headers);
	headers.set("X-Trace-Id", extractPloyTraceId(request));
	return new Request(request, { headers });
}

export default {
	async fetch(request, platformEnv, ctx) {
		request = ensureTraceRequest(request);
		const trustedInternal = request.headers.get("X-Ploy-Trusted-Internal") === "true";
		const runtimeHost = trustedInternal
			? request.headers.get("X-Ploy-Host") || new URL(request.url).host
			: new URL(request.url).host;
		const userEnv = { vars: platformEnv.vars ?? {} };
		${initializations.join("\n\t\t")}
		${envInjections.join("\n\t\t")}
		${queueMessageHandler}
		${workflowExecutionHandler}
		${timerFireHandler}
		${emailTriggerHandler}
		${authHookHandler}

		// Handle internal cron trigger delivery requests. These must never fall
		// through to the user fetch handler — a framework fetch (e.g. Next.js)
		// would render an HTML page instead of running the scheduled handler.
		if (request.headers.get("X-Ploy-Cron-Trigger") === "true") {
			const cronHandlerModule = ${scheduledSource};
			if (!cronHandlerModule || typeof cronHandlerModule.scheduled !== "function") {
				return new Response(JSON.stringify({ success: false, error: "No scheduled handler found in this deployment. Export a scheduled(event, env, ctx) handler to process cron triggers." }), {
					status: 500,
					headers: { "Content-Type": "application/json" },
				});
			}
			const cronExpression = request.headers.get("X-Ploy-Cron-Expression");
			if (!cronExpression) {
				return new Response(JSON.stringify({ success: false, error: "Missing X-Ploy-Cron-Expression header" }), {
					status: 400,
					headers: { "Content-Type": "application/json" },
				});
			}
			const scheduledTime = parseInt(request.headers.get("X-Ploy-Cron-Scheduled-Time") || String(Date.now()), 10);
			let noRetryFlag = false;
			const event = {
				cron: cronExpression,
				scheduledTime,
				noRetry() { noRetryFlag = true; }
			};
			const cronBindingId = request.headers.get("X-Ploy-Cron-Binding-Id");
			const cronBindingName = request.headers.get("X-Ploy-Cron-Name");
			const cronExecutionId = request.headers.get("X-Ploy-Cron-Execution-Id");
			if (trustedInternal && cronBindingId && cronBindingName && cronExecutionId) {
				// Public identity metadata only: consumers must still verify their signed pins.
				event.platformContext = {
					...${JSON.stringify({ organizationId: config.organizationId, projectId: config.projectId, deploymentId: config.deploymentId, databaseBindings: config.databaseBindings.map(({ bindingName, databaseId }) => ({ bindingName, databaseId })), cacheBindings: config.cacheBindings.map(({ bindingName, cacheId, cacheName }) => ({ bindingName, cacheId, cacheName })) })},
					cronBindingId, cronBindingName, cronExecutionId,
				};
			}
			try {
				await ${asDelivery(inPloyContext("cronHandlerModule.scheduled(event, userEnv, ctx)"))};
				return new Response(JSON.stringify({ success: true, noRetry: noRetryFlag }), {
					headers: { "Content-Type": "application/json" },
				});
			} catch (error) {
				if (isServiceUnavailableError(error)) {
					return createServiceUnavailableResponse(error, request);
				}
				return new Response(JSON.stringify({ success: false, error: formatErrorForStorage(error) }), {
					status: 500,
					headers: { "Content-Type": "application/json" },
				});
			}
		}

		if (__ployHasMalformedRouterState(request)) {
			return new Response("Invalid Next-Router-State-Tree header", {
				status: 400,
				headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
			});
		}

		// Wrap with Ploy context for getPloyContext() support in Next.js
		const userHeaders = new Headers(request.headers);
		for (const name of Array.from(userHeaders.keys())) {
			if (name.toLowerCase().startsWith("x-ploy-")) userHeaders.delete(name);
		}
		const userRequest = ${
			config.publicProtocol === "https"
				? "__ployPublicRequest(request, userHeaders)"
				: "new Request(request, { headers: userHeaders })"
		};
		// Nothing in this context, env included, may reach the request itself: a
		// response keeps the context it was created in, so the two would keep each
		// other in memory. The headers are the request's own, so changes to them show.
		const ployContext = {
			env: userEnv,
			cf: userRequest.cf,
			ctx,
			request: { url: userRequest.url, method: userRequest.method, headers: userRequest.headers },
		};
		try {
			return await runWithPloyContext(ployContext, async () => {
				return ${userFetch};
			});
		} catch (error) {
			if (isServiceUnavailableError(error)) {
				return createServiceUnavailableResponse(error, request);
			}
			throw error;
		}
	}
};
`.trim();
}

// noinspection JSUnusedGlobalSymbols
// Loopback entrypoint bound into customer workers in place of raw platform
// services. Its props are set by the handler when the worker is loaded.
export const PloyScopedService = {
	async fetch(
		request: Request,
		env: Env,
		ctx: HandlerContext,
	): Promise<Response> {
		const props = ctx.props && "service" in ctx.props ? ctx.props : undefined;
		if (props?.projectId) {
			announceScopedCall(props.projectId);
		}
		if (props?.service === "fs" && props.fs) {
			return await handleFsScopedRequest(request, env, props.fs);
		}
		if (props?.service === "db" && props.deploymentId) {
			return await dependencyFailures.fetch(
				request,
				props.deploymentId,
				"db",
				DB_SERVICE_TIMEOUT_MS,
				(scoped) => fetchScopedService(scoped, env, props),
			);
		}
		return await fetchScopedService(request, env, props);
	},
};

interface AiTokenServiceProps {
	aiTokenScope: AiTokenScope;
}

// noinspection JSUnusedGlobalSymbols
// Loopback entrypoint that gives an AI-enabled worker a current AI token for
// the deployment its props pin, so a cached worker never needs a reload to keep
// a valid token.
export const PloyAiTokenService = {
	async fetch(
		_request: Request,
		_env: Env,
		ctx: HandlerContext,
	): Promise<Response> {
		const scope =
			ctx.props && "aiTokenScope" in ctx.props
				? ctx.props.aiTokenScope
				: undefined;
		if (!scope) {
			return new Response("AI token service is not configured", {
				status: 403,
			});
		}
		return Response.json(await aiScopeCredential(scope));
	},
};

interface AnonymousOutboundProps {
	outboundProjectId: string;
}

// noinspection JSUnusedGlobalSymbols
// Loopback entrypoint for the internet requests of a worker whose project has
// request logs "off". It removes what names the project or its caller.
export const PloyAnonymousOutbound = {
	async fetch(
		request: Request,
		env: Env,
		ctx: HandlerContext,
	): Promise<Response> {
		if (!ctx.props || !("outboundProjectId" in ctx.props)) {
			return new Response("Outbound service is not configured", {
				status: 403,
			});
		}
		return await env.outbound.fetch(
			anonymousOutboundRequest(request, ctx.props.outboundProjectId),
		);
	},
};

// noinspection JSUnusedGlobalSymbols
// Loopback entrypoint backing a service binding: it re-enters this handler's
// own request pipeline as the bound target deployment, so the call is a
// function call inside this workerd instance rather than a network request.
// The target is fixed by the props the handler pins at worker-load time.
export const PloyDeploymentService = {
	async fetch(
		request: Request,
		env: Env,
		ctx: HandlerContext,
	): Promise<Response> {
		const props =
			ctx.props && "targetDeploymentId" in ctx.props ? ctx.props : undefined;
		if (!props) {
			return new Response("Service binding is not configured", {
				status: 403,
			});
		}

		// The tail cannot trust this request's headers, which the calling worker
		// wrote, so the call is attributed from what its props pin instead.
		const requestId = crypto.randomUUID();
		const serviceCall: ServiceCallMarker = {
			requestId,
			deploymentId: props.targetDeploymentId,
			host: props.targetHost,
			callerDeploymentId: props.callerDeploymentId,
		};
		// eslint-disable-next-line no-console
		console.info({ [SERVICE_CALL_MARKER]: serviceCall });

		const depth = serviceInvocationDepth(request);
		if (depth >= MAX_SERVICE_DEPTH) {
			return new Response("Service binding loop detected", { status: 508 });
		}
		const release = acquireServiceCallSlot(props.callerOrganizationId);
		if (!release) {
			return new Response("Too many service binding calls in flight", {
				status: 429,
			});
		}

		try {
			return await handler.fetch(
				scopeDeploymentRequest(request, props, depth, requestId),
				env,
				ctx,
			);
		} finally {
			release();
		}
	},
};

const handler = {
	fetch: async (
		request: Request,
		env: Env,
		ctx: HandlerContext,
	): Promise<Response> =>
		await withReports(async () => await dispatcher.fetch(request, env, ctx)),
};

const dispatcher = {
	async fetch(
		request: Request,
		env: Env,
		ctx: HandlerContext,
	): Promise<Response> {
		// Access identity headers are only ever set by the protection gate below.
		let event = stripAccessIdentity(withRequestId(request));
		const requestId = event.headers.get(REQUEST_ID_HEADER)!;
		const observation: ResponseAttribution = {
			response_source: "platform",
			failure_domain: "none",
			error_code: "none",
			attribution: "unknown",
		};
		const attemptStarted = performance.now();
		const timer = shouldRecordTiming(
			event,
			timingSampleRate(env.PLOY_TIMING_SAMPLE_RATE),
		)
			? createRequestTimer()
			: undefined;
		const attemptId = crypto.randomUUID();
		let responseAttemptId: string = attemptId;
		let responseSource: DiagnosticEvent["responseSource"] = "platform";
		let phase: DiagnosticEvent["phase"] = "resolve";
		// An `isr` deployment's wrapper sets x-ploy-cache itself (and drops any
		// the app sets), so only then does it pass the x-ploy-* filter below.
		let keepsNextjsCacheHeader = false;
		let protectedHost = false;
		let scope: Pick<
			DiagnosticEvent,
			"projectId" | "deploymentId" | "organizationId"
		> = {};
		// A request that reaches no deployment is not recorded either: its host
		// can still belong to a project whose request logs are off.
		let requestLogs = "unknown" as RequestLogsState;
		const decideRequestLogs = (state: RequestLogsState) => {
			requestLogs = state;
			decideReports(state);
		};
		const emit = (
			kind: DiagnosticEvent["kind"],
			code: DiagnosticEvent["code"],
			causeEventId?: string,
			dependency?: DiagnosticEvent["service"],
		) => {
			const eventId = crypto.randomUUID();
			if (requestLogs !== "full") {
				return eventId;
			}
			const task = sendDiagnostic(env, {
				version: 1,
				eventId,
				dependency,
				requestId,
				traceId: event.headers.get("X-Trace-Id") ?? undefined,
				attemptId,
				...scope,
				kind,
				code,
				causeEventId,
				service: "handler",
				phase,
				responseSource,
				timestamp: new Date().toISOString(),
				durationMs: performance.now() - attemptStarted,
				streamState: "unknown",
			});
			ctx.waitUntil?.(task);
			return eventId;
		};
		let resolveFailure: string | undefined;
		const resolverService: Fetcher = {
			fetch: async (input, init) => {
				try {
					const response = await env.internal.fetch(input, init);
					if (response.status >= 500) {
						resolveFailure = emit(
							"dependency_failure",
							"unavailable",
							undefined,
							"internal",
						);
					}
					return response;
				} catch (error) {
					resolveFailure = emit(
						"dependency_failure",
						"connection_failed",
						undefined,
						"internal",
					);
					throw error;
				}
			},
		};
		const handleRequest = async (): Promise<Response> => {
			const url = new URL(event.url);
			let pathname = url.pathname;
			let malformedPath = false;
			try {
				pathname = decodeURIComponent(pathname);
			} catch {
				// Refused below, once it is known whether the request may be logged.
				malformedPath = true;
			}
			const trustedInternal =
				event.headers.get("X-Ploy-Trusted-Internal") === "true";
			// For internal routing (e.g., workflow execution), use X-Ploy-Host header
			// This is needed because Node.js fetch may not allow setting the Host header
			const ployHostHeader = trustedInternal
				? event.headers.get("X-Ploy-Host")
				: null;
			const hostHeader = event.headers.get("Host");
			const urlHost = url.hostname;
			const host = ployHostHeader
				? ployHostHeader.split(":")[0]
				: urlHost.startsWith("localhost") && hostHeader
					? hostHeader.split(":")[0]
					: urlHost;

			if (isFilesOriginHost(env, host)) {
				return await handleFilesOriginRequest(event, env);
			}

			if (host.startsWith("localhost")) {
				if (pathname === "/") {
					return new Response("OK");
				}
				return new Response("Not Found", { status: 404 });
			}

			// Skew protection: pin this request to a specific deployment when the
			// client supplies one via the `?dpl=` query param or `x-deployment-id`
			// header. Framework-managed requests (e.g. Next.js chunk/RSC fetches) carry
			// this so they resolve to the deployment that served the page. Internal
			// asset fetches from a pinned dynamic worker carry `X-Ploy-Asset-Fetch`
			// (the worker's own deployment id), which must pin too so those assets come
			// from that same deployment rather than the latest.
			//
			// The pin is user-controlled, so it is bounded to a deployment-id shape
			// (short alphanumeric id) before use; malformed pins are ignored.
			const rawPin =
				url.searchParams.get("dpl") ||
				event.headers.get("x-deployment-id") ||
				(trustedInternal ? event.headers.get("X-Ploy-Asset-Fetch") : null) ||
				undefined;
			const pin =
				rawPin && /^[A-Za-z0-9_-]{1,64}$/.test(rawPin) ? rawPin : undefined;
			const rawTrustedProjectId = trustedInternal
				? event.headers.get("X-Ploy-Project-Id")
				: null;
			const rawTrustedDeploymentId = trustedInternal
				? event.headers.get("X-Ploy-Deployment-Id")
				: null;
			const hasTrustedScopeHeader =
				rawTrustedProjectId !== null || rawTrustedDeploymentId !== null;
			const validTrustedScope =
				rawTrustedProjectId &&
				rawTrustedDeploymentId &&
				/^[A-Za-z0-9_-]{1,64}$/.test(rawTrustedProjectId) &&
				/^[A-Za-z0-9_-]{1,64}$/.test(rawTrustedDeploymentId);
			if (hasTrustedScopeHeader && !validTrustedScope) {
				return new Response("Invalid trusted deployment scope", {
					status: 400,
				});
			}
			const trustedScope = validTrustedScope
				? {
						projectId: rawTrustedProjectId,
						deploymentId: rawTrustedDeploymentId,
					}
				: undefined;
			// Service bindings may chain (A -> B -> C). Refuse a request that has
			// bounced through too many of them rather than letting a cycle exhaust
			// the isolate. Only trusted internal requests carry the header.
			if (
				trustedInternal &&
				serviceInvocationDepth(event) > MAX_SERVICE_DEPTH
			) {
				return new Response("Service binding loop detected", { status: 508 });
			}
			const canUseHostFallback = !pin && !trustedScope;
			// Pinned and unpinned traffic to the same host use distinct cache keys.
			const cacheKey = trustedScope
				? `runtime:${trustedScope.projectId}:${trustedScope.deploymentId}:${host}`
				: pin
					? `${host}:${pin}`
					: host;

			let deployment: ResolvedDeployment | null;
			const staleIfErrorMs = env.DEPLOYMENT_CACHE_STALE_IF_ERROR_MS
				? Number(env.DEPLOYMENT_CACHE_STALE_IF_ERROR_MS)
				: 60 * 60 * 1000;
			try {
				// Cache TTL configuration (in milliseconds)
				// Positive cache (found deployments): default 5 seconds
				// Negative cache (404s): default 30 seconds to prevent repeated lookups
				const positiveTtlMs = env.DEPLOYMENT_CACHE_TTL_MS
					? Number(env.DEPLOYMENT_CACHE_TTL_MS)
					: 5000;
				const negativeTtlMs = env.DEPLOYMENT_CACHE_NEGATIVE_TTL_MS
					? Number(env.DEPLOYMENT_CACHE_NEGATIVE_TTL_MS)
					: 30000;

				timer?.describe("resolve", "hit");
				const cached = await env.memoryCache.read<CachedDeployment>(
					`deployment:${cacheKey}`,
					async () => {
						timer?.describe("resolve", "miss");
						const resolved = await resolveDeployment(
							host,
							resolverService,
							pin,
							trustedScope,
							requestId,
						);
						const isNegative = resolved === null;
						// Never retain a negative result for a user-supplied pin: a stream
						// of random valid-shaped pins would otherwise fill the cache and
						// evict hot unpinned host entries. A 0ms TTL is pruned on the next
						// cache write and is never served.
						const ttl = isNegative ? (pin ? 0 : negativeTtlMs) : positiveTtlMs;
						return {
							value: {
								deployment: resolved,
							},
							expiration: Date.now() + ttl,
						};
					},
				);
				deployment = cached.deployment;
				decideRequestLogs(
					deployment ? resolvedRequestLogs(deployment) : "unknown",
				);
				// Only ordinary host resolutions seed the bounded stale-if-error fallback
				// map. Exact browser pins and trusted delivery scopes must fail closed.
				if (canUseHostFallback) {
					setDeploymentFallback(host, deployment, staleIfErrorMs);
					if (deployment) {
						oldCopies.resolved(host, deployment);
					}
				}
			} catch (error) {
				decideRequestLogs("unknown");
				const fallback = canUseHostFallback
					? getDeploymentFallback(host)
					: { hit: false as const, deployment: null };
				if (fallback.hit) {
					report("warn", "[handler] Serving stale deployment fallback", error, {
						hostname: host,
						hasDeployment: fallback.deployment !== null,
					});
					deployment = fallback.deployment;
					if (deployment?.requestLogs === "off") {
						decideRequestLogs("off");
					}
				} else {
					report("error", "[handler] Failed to resolve deployment", error, {
						hostname: host,
					});
					Object.assign(observation, platformDependencyFailure);
					emit("platform_failure", "unavailable", resolveFailure);
					return createServiceUnavailableResponse(
						createServiceUnavailableError("internal", error),
						event,
					);
				}
			}

			if (malformedPath) {
				return new Response("Bad Request", {
					status: 400,
					headers: { "Cache-Control": "no-store" },
				});
			}

			if (!deployment) {
				return new Response("Deployment not found", {
					status: 404,
					headers: { "Cache-Control": "no-store" },
				});
			}

			// An ASSETS binding fetch names its host itself, so it may only reach
			// its own project's deployments; otherwise it would read another
			// tenant's protected deployment as a trusted internal request.
			if (
				trustedInternal &&
				event.headers.has("X-Ploy-Asset-Fetch") &&
				event.headers.get("X-Ploy-Asset-Project") !== deployment.projectId
			) {
				return new Response("Deployment not found", {
					status: 404,
					headers: { "Cache-Control": "no-store" },
				});
			}

			const internal: Fetcher = {
				fetch: async (input, init) =>
					await env.internal.fetch(input, {
						...init,
						headers: serviceCallerHeaders(init?.headers, requestLogs),
					}),
			};
			protectedHost = Boolean(deployment.accessProtection);
			const signedFile = await handleAppSignedFileRequest(
				event,
				env,
				host,
				deployment.organizationId,
			);
			if (signedFile) {
				return signedFile;
			}

			// A protected host serves nothing before the visitor signs in.
			// Service binding calls and platform deliveries are trusted and never
			// come in over the public edge.
			const serviceCall =
				ctx.props && "targetDeploymentId" in ctx.props ? ctx.props : undefined;
			if (deployment.accessProtection && !trustedInternal && !serviceCall) {
				let access: DeploymentAccessResult;
				try {
					access = await enforceDeploymentAccess(event, {
						internal,
						memoryCache: env.memoryCache,
						projectId: deployment.projectId,
						host,
						publicOrigin: `${resolvePublicProtocol(env)}://${url.hostname.startsWith("localhost") && hostHeader ? hostHeader : url.host}`,
						signInUrl: deployment.accessProtection.signInUrl,
					});
				} catch (error) {
					Object.assign(observation, platformDependencyFailure);
					emit("platform_failure", "unavailable");
					return createServiceUnavailableResponse(
						createServiceUnavailableError("internal", error),
						event,
					);
				}
				if ("response" in access) {
					return access.response;
				}
				event = access.request;
			}

			// A redirecting custom domain (e.g. www -> apex) serves nothing: answer
			// before any auth proxying, region forwarding or asset lookup.
			if (deployment.redirect) {
				return new Response(null, {
					status: deployment.redirect.statusCode,
					headers: {
						// `url.pathname` rather than the decoded `pathname`: the Location
						// header must stay percent-encoded.
						Location: buildRedirectUrl(
							deployment.redirect.url,
							url.pathname,
							url.search,
						),
					},
				});
			}

			if (deployment.building) {
				if (
					(event.method === "GET" || event.method === "HEAD") &&
					event.headers.get("Accept")?.includes("text/html")
				) {
					return createBuildingPageResponse(
						deployment.building.buildUrl,
						event.method,
					);
				}
				return new Response("Deployment not found", {
					status: 404,
					headers: { "Cache-Control": "no-store" },
				});
			}

			// Jobs of an organization over its allowance are held by the broker
			// before dispatch; one already dispatched finishes rather than failing.
			if (deployment.usageLimited && invocationKind(event) === "request") {
				return usageLimitedResponse();
			}

			const { projectId, deploymentId, projectKind } = deployment;

			if (!deploymentId || !projectKind) {
				return new Response("Deployment not found", {
					status: 404,
					headers: { "Cache-Control": "no-store" },
				});
			}

			// A service binding was resolved when the calling worker loaded. Check
			// the organization again in case either project has moved since.
			const serviceProps =
				ctx.props && "targetDeploymentId" in ctx.props ? ctx.props : undefined;
			if (
				serviceProps &&
				deployment.organizationId !== serviceProps.callerOrganizationId
			) {
				return new Response(
					"Service binding target is not in the caller's organization",
					{ status: 403, headers: { "Cache-Control": "no-store" } },
				);
			}

			scope = {
				projectId,
				deploymentId,
				organizationId: deployment.organizationId,
			};
			emit("scope", "none");
			// Native dispatcher identity lets the tail distinguish this from customer logs.
			// eslint-disable-next-line no-console
			console.info({
				__ployRequestScope: {
					requestId,
					deploymentId,
					projectId,
					organizationId: deployment.organizationId,
					requestLogs,
				},
			});
			if (requestLogs === "off") {
				rememberProjectHost(projectId, host);
			}
			// Web analytics stores each visit with its time.
			const webAnalytics =
				requestLogs === "full" ? deployment.webAnalytics : undefined;
			phase = "assets";
			timer?.enter("assets");
			const fsDir = `sites/${projectId}/${deploymentId}/`;

			const publicOrigin = `${resolvePublicProtocol(env)}://${url.hostname.startsWith("localhost") && hostHeader ? hostHeader : url.host}`;
			const webAnalyticsPrepared = prepareWebAnalyticsRequest(event, {
				config: webAnalytics,
				pathname,
				trustedInternal,
			});
			const response = await (async (): Promise<Response> => {
				if (pathname.startsWith(WEB_ANALYTICS_PREFIX)) {
					return await handleWebAnalyticsRequest(event, pathname, {
						config: webAnalytics,
						trustedInternal,
						publicOrigin,
						host,
						clientIp: webAnalyticsClientIp(request, env),
						projectId,
						deploymentId,
						internal: env.internal,
					});
				}

				// Handle Ploy Auth routes (/_ploy/auth/*)
				if (pathname.startsWith("/_ploy/auth/")) {
					const authBinding = deployment.authBinding;
					if (!authBinding) {
						return new Response(
							JSON.stringify({
								error: "Auth is not configured for this project",
							}),
							{
								status: 404,
								headers: { "Content-Type": "application/json" },
							},
						);
					}

					// Forward through the deployment-scoped auth proxy. The internal
					// service looks up the signing key and never returns it to the handler.
					const authPath = url.pathname.replace(/^\/_ploy\/auth/, "/auth");
					let response: Response;
					try {
						response = await internal.fetch(
							`http://internal/runtime/${encodeURIComponent(projectId)}/${encodeURIComponent(deploymentId)}${authPath}${url.search}`,
							{
								method: event.method,
								headers: authProxyHeadersForEnv(event, env, {
									requestId,
									attemptId,
									publicOrigin,
								}),
								body:
									event.method !== "GET" && event.method !== "HEAD"
										? event.body
										: undefined,
								// OAuth starts and callbacks answer with redirects that belong
								// to the browser, not to this hop.
								redirect: "manual",
							},
						);
					} catch (error) {
						const cause = emit(
							"dependency_failure",
							"connection_failed",
							undefined,
							"auth",
						);
						Object.assign(observation, platformDependencyFailure);
						emit("platform_failure", "unavailable", cause);
						return createServiceUnavailableResponse(
							createServiceUnavailableError("internal", error),
							event,
						);
					}

					if (response.status >= 500) {
						Object.assign(observation, platformDependencyFailure);
						const cause = emit(
							"dependency_failure",
							"unavailable",
							undefined,
							"auth",
						);
						emit(
							"platform_failure",
							"unavailable",
							response.headers.get("X-Ploy-Cause-Event-Id") ?? cause,
						);
					}
					// Return the response from auth service
					return new Response(response.body, {
						status: response.status,
						headers: response.headers,
					});
				}

				// Region-based routing for databases
				const currentRegion = env.REGION ?? "us-central1";
				const dbPrimaryRegion = env.DB_PRIMARY_REGION ?? "us-central1";

				const hasDBBindings = (deployment.databaseBindings ?? []).length > 0;

				// Forward to primary region if deployment uses databases and we're not in primary region
				if (hasDBBindings && currentRegion !== dbPrimaryRegion) {
					// Forward entire request to primary region
					try {
						const forwarded = await env.primary.fetch(event.url, {
							method: event.method,
							headers: event.headers,
							body: event.body,
						});
						Object.assign(observation, trustedResponseAttribution(forwarded));
						const source = forwarded.headers.get("X-Ploy-Response-Source");
						responseSource =
							source === "application" || source === "platform"
								? source
								: "unknown";
						responseAttemptId =
							forwarded.headers.get("X-Ploy-Attempt-Id") ?? attemptId;
						return forwarded;
					} catch (error) {
						const cause = emit(
							"dependency_failure",
							"connection_failed",
							undefined,
							"handler",
						);
						Object.assign(observation, platformDependencyFailure);
						emit("platform_failure", "unavailable", cause);
						return createServiceUnavailableResponse(
							createServiceUnavailableError("primary handler", error),
							event,
						);
					}
				}

				// projectKind includes the historical project fallback. Only a stored
				// deployment kind opts into strict manifest validation and static routes.
				const mode: AssetReadMode =
					projectKind === "static"
						? deployment.deploymentKind === "static"
							? "static"
							: "legacy-static"
						: "dynamic";
				let buildManifest: BuildManifest | null;
				try {
					buildManifest = await cachedBuildManifest(
						env,
						projectId,
						deploymentId,
						mode,
					);
				} catch (error) {
					if (projectKind !== "static") {
						throw error;
					}
					Object.assign(observation, platformDependencyFailure);
					emit("platform_failure", "unavailable");
					return new Response(
						event.method === "HEAD" ? null : "Service Unavailable",
						{
							status: 503,
							headers: { "Cache-Control": "private, no-store" },
						},
					);
				}
				const dynamicBuildManifest =
					projectKind === "dynamic" ? buildManifest : null;

				if (
					projectKind === "dynamic" &&
					dynamicBuildManifest?.assets &&
					trustedInternal &&
					event.headers.get("X-Ploy-Asset-Fetch") === deploymentId
				) {
					const s3Config = getS3Config(env);
					if (!s3Config) {
						throw new Error("S3 configuration is required");
					}

					const s3Client = createS3Client(s3Config, env.s3);
					const assetResponse = await tryServeDynamicAsset(
						s3Client,
						fsDir,
						pathname,
						event,
						dynamicBuildManifest,
					);
					return assetResponse ?? new Response("Not Found", { status: 404 });
				}

				// Only the scoped ASSETS fetch above may read raw OpenNext cache payloads.
				if (isPrivateNextJsCachePath(pathname)) {
					return new Response("Not Found", { status: 404 });
				}

				// Static projects serve only files from the assets directory. Builds
				// without an asset index (older deployments) probe storage instead.
				if (projectKind === "static") {
					const s3Config = getS3Config(env);
					if (!s3Config) {
						throw new Error("S3 configuration is required");
					}

					const s3Client = createS3Client(s3Config, env.s3);
					const assetResponse = await tryServeDynamicAsset(
						s3Client,
						fsDir,
						pathname,
						event,
						buildManifest ?? { version: 1 },
						{
							mode,
							staticFallback:
								!pin &&
								!trustedInternal &&
								!serviceCall &&
								deployment.staticAssetFallback
									? { ...deployment.staticAssetFallback, projectId, env }
									: undefined,
							// The signed request client preserves open/suffix ranges and 416 responses.
							rawStorage: () =>
								createS3RequestClient(s3Config, (input, init) =>
									env.s3.fetch(input, init),
								),
						},
					);
					const response =
						assetResponse ??
						new Response(event.method === "HEAD" ? null : "Not Found", {
							status: 404,
						});
					if (response.status === 404) {
						response.headers.set("Cache-Control", "no-store");
					}
					return response;
				}

				if (
					dynamicBuildManifest?.assets &&
					!shouldRunWorkerFirst(
						pathname,
						dynamicBuildManifest.assets.runWorkerFirst,
					)
				) {
					const s3Config = getS3Config(env);
					if (!s3Config) {
						throw new Error("S3 configuration is required");
					}

					const s3Client = createS3Client(s3Config, env.s3);
					const assetResponse = await tryServeDynamicAsset(
						s3Client,
						fsDir,
						pathname,
						event,
						dynamicBuildManifest,
					);
					if (assetResponse) {
						return assetResponse;
					}
				}

				// For dynamic projects, serve assets if they match specific patterns
				// Handle Next.js image optimization requests with pass-through proxy
				if (pathname === "/_next/image") {
					const imageUrl = url.searchParams.get("url");
					if (!imageUrl) {
						return new Response("Missing url parameter", { status: 400 });
					}

					return await handleImageProxy({
						imageUrl,
						method: event.method,
						fsDir,
						env,
					});
				}

				if (shouldUseLegacyAssetFallback(dynamicBuildManifest, pathname)) {
					const s3Config = getS3Config(env);
					if (!s3Config) {
						throw new Error("S3 configuration is required");
					}

					const s3Client = createS3Client(s3Config, env.s3);
					if (event.method === "GET" || event.method === "HEAD") {
						const asset = await serveStoredAsset(
							s3Client,
							fsDir,
							pathname,
							event,
							"dynamic",
						);
						if (asset) {
							return asset;
						}
					}
				}

				const loadable = { ...deployment, deploymentId };
				const loaderId = deploymentLoaderId(loadable);
				if (
					parseTenantCpuShareLimit(env.TENANT_CPU_SHARE_LIMIT) !== undefined &&
					invocationKind(event) === "request"
				) {
					const refresh = throttledTenants.refresh(env.tail as Fetcher);
					if (refresh) {
						ctx.waitUntil?.(refresh);
					}
					if (throttledTenants.has(projectId)) {
						return tenantThrottledResponse();
					}
				}
				phase = "load";
				oldCopies.used(
					loaderId,
					deploymentId,
					trustedScope !== undefined && !serviceCall,
					serviceCall?.callerDeploymentId,
				);
				const worker = loadDeploymentWorker(
					env,
					ctx,
					loadable,
					dynamicBuildManifest,
					{ loaderId, timer, tail: true },
				);

				phase = "invoke";
				timer?.enter("invoke");
				responseSource = "application";
				keepsNextjsCacheHeader = usesNextjsIsrCache(dynamicBuildManifest);
				Object.assign(observation, {
					response_source: "application",
					failure_domain: "unknown",
					error_code: "application_response",
					attribution: "unknown",
				});
				const defaultEntrypoint = worker.getEntrypoint(
					undefined,
					entrypointOptions(
						invocationCpuLimitMs(deployment, invocationKind(event)),
					),
				);
				// A 503 from the worker counts as a platform dependency failure only
				// when this side of its scoped bindings saw a platform service fail
				// for this attempt; the worker can build the same 503 by itself.
				const attributeDependencyFailure = (invoked: Response): Response => {
					const failure =
						invoked.status === 503
							? dependencyFailures.failure(attemptId)
							: undefined;
					if (failure) {
						responseSource = "platform";
						Object.assign(observation, {
							...platformDependencyFailure,
							error_code:
								failure.code === "timeout"
									? "dependency_timeout"
									: "dependency_connection_failed",
						});
						const cause = emit(
							"dependency_failure",
							failure.code,
							undefined,
							failure.service,
						);
						emit("platform_failure", "unavailable", cause);
					}
					return invoked;
				};
				dependencyFailures.open(attemptId, deploymentId);
				try {
					const headers = new Headers(event.headers);
					headers.set("X-Ploy-Attempt-Id", attemptId);
					headers.set(TENANT_HEADER, projectId);
					// Tells the tail how to treat what the user worker logs.
					headers.delete(REQUEST_LOGS_HEADER);
					if (requestLogs !== "full") {
						headers.set(REQUEST_LOGS_HEADER, requestLogs);
					}
					// Lets the tail join the user worker's CPU time onto this request.
					// eslint-disable-next-line no-console
					console.info({
						__ployUserWorkerAttempt: workerUsageKey(projectId, attemptId),
					});
					return attributeDependencyFailure(
						await defaultEntrypoint.fetch(new Request(event, { headers })),
					);
				} catch (error) {
					if (isServiceUnavailableError(error)) {
						return attributeDependencyFailure(
							createServiceUnavailableResponse(error, event),
						);
					}
					if (isCpuLimitExceededError(error)) {
						const kind = invocationKind(event);
						const startupLimits = workerStartupLimits(
							env.WORKER_STARTUP_CPU_LIMIT_MS,
						);
						// eslint-disable-next-line no-console
						console.error(
							cpuLimitExceededLogMessage(error, kind, {
								invocation: invocationCpuLimitMs(deployment, kind),
								startup:
									"limits" in startupLimits
										? startupLimits.limits.startupCpuMs
										: undefined,
							}),
						);
						Object.assign(observation, CPU_LIMIT_EXCEEDED_ATTRIBUTION);
						emit("application_exception", "resource_limit");
						return cpuLimitExceededResponse(
							error,
							event.headers.get("X-Ploy-Trusted-Internal") === "true",
						);
					}
					if (isMemoryLimitExceededError(error)) {
						// eslint-disable-next-line no-console
						console.error(
							memoryLimitExceededLogMessage(error, invocationKind(event)),
						);
						Object.assign(observation, memoryLimitExceededAttribution(error));
						emit("application_exception", "resource_limit");
						return memoryLimitExceededResponse(error);
					}
					throw error;
				} finally {
					dependencyFailures.close(attemptId);
				}
			})().catch((error: unknown) => {
				if (phase !== "invoke") {
					report("error", "[handler] Platform request failed", error);
					emit("platform_failure", "internal");
					return new Response("Internal Server Error", { status: 500 });
				}
				throw error;
			});
			const observedResponse = withTraceHeaders(
				await injectWebAnalytics(event, response, {
					config: webAnalytics,
					prepared: webAnalyticsPrepared,
					publicOrigin,
				}),
				projectId,
				deploymentId,
			);
			for (const key of Array.from(observedResponse.headers.keys())) {
				if (
					key.startsWith("x-ploy-") &&
					!["x-ploy-project-id", "x-ploy-deployment-id"].includes(key) &&
					!(keepsNextjsCacheHeader && key === "x-ploy-cache")
				) {
					observedResponse.headers.delete(key);
				}
			}
			observedResponse.headers.set("X-Ploy-Response-Source", responseSource);
			observedResponse.headers.set("X-Ploy-Attempt-Id", responseAttemptId);
			observedResponse.headers.set("X-Request-Id", requestId);

			return compressHandlerResponse(
				event,
				observedResponse,
				env.RESPONSE_COMPRESSION,
			);
		};
		let response: Response;
		try {
			response = await handleRequest();
		} catch (error) {
			// eslint-disable-next-line no-console
			console.error("[handler] Request failed", {
				...(requestLogs === "full" ? { request_id: requestId } : {}),
				response_source: responseSource,
				failure_domain: "unknown",
				error_code:
					observation.response_source === "application"
						? "worker_invocation_failed"
						: "platform_request_failed",
				attribution: "unknown",
			});
			// An uncaught error reaches the edge without the header that keeps the
			// request out of its records. A calling worker is told of the error.
			if (
				requestLogs === "full" ||
				(ctx.props && "targetDeploymentId" in ctx.props)
			) {
				throw error;
			}
			// In place of the line that the runtime reports for an uncaught error,
			// so that the request costs the same.
			// eslint-disable-next-line no-console
			console.error("[handler] Uncaught error");
			return new Response("Internal Server Error", {
				status: 500,
				headers: {
					[REQUEST_LOGS_HEADER]: "off",
					"Cache-Control": "private, no-store",
				},
			});
		} finally {
			// Afterwards, so that a request for an old copy still finds it.
			dropOldCopies(env);
		}
		observation.response_source = responseSource;
		if (
			response.status < 500 &&
			observation.failure_domain !== "application_input"
		) {
			observation.failure_domain = "none";
			observation.error_code = "none";
		} else if (
			response.status >= 500 &&
			observation.failure_domain === "none"
		) {
			observation.failure_domain = "unknown";
			observation.error_code = "unknown";
		}
		response = withRequestAttribution(response, requestId, observation);
		// The shared edge cache runs before deployment access checks. Override
		// asset and worker cache policies here, including on early responses.
		// Its key has the query but no headers, so a response for a deployment
		// chosen with x-deployment-id would be stored for everyone.
		if (
			protectedHost ||
			(event.headers.has("x-deployment-id") &&
				!new URL(event.url).searchParams.get("dpl"))
		) {
			response.headers.set("Cache-Control", "private, no-store");
			// A CDN can prefer its own variant, such as
			// Cloudflare-CDN-Cache-Control, over Cache-Control.
			for (const name of [...response.headers.keys()]) {
				if (name.endsWith("cdn-cache-control")) {
					response.headers.delete(name);
				}
			}
			response.headers.delete("Surrogate-Control");
			response.headers.delete("Souin-Cache-Control");
		}
		if (requestLogs !== "full") {
			response.headers.set(REQUEST_LOGS_HEADER, "off");
		}
		if (timer) {
			response.headers.append("Server-Timing", timer.serverTiming());
		}
		if (response.headers.has("X-Ploy-Attempt-Id")) {
			return response;
		}
		const early = new Response(response.body, response);
		early.headers.set("X-Ploy-Attempt-Id", attemptId);
		early.headers.set("X-Ploy-Response-Source", responseSource);
		early.headers.set("X-Request-Id", requestId);
		return early;
	},
};

export default handler;

const platformDependencyFailure: ResponseAttribution = {
	response_source: "platform",
	failure_domain: "platform_dependency",
	error_code: "dependency_unavailable",
	attribution: "confirmed",
};
export function aiRuntimeCode(): string {
	return AI_RUNTIME_CODE;
}

/**
 * Runtime module holding an AI-enabled worker's AI token. The worker is loaded
 * with a token that has at least half its lifetime left; once that half has
 * passed, the next invocation fetches a newer one from the handler's
 * PloyAiTokenService, updating PLOY_AI_TOKEN in env and process.env. Code that
 * read the token once (a client built at module scope) keeps sending the old
 * value, so fetches to the AI service swap any token this module issued for the
 * current one.
 */
export function aiCredentialRuntimeCode(credential: ScopeCredential): string {
	return `let credential = ${JSON.stringify(credential)};
const issued = new Set([credential.token]);
const MAX_ISSUED_TOKENS = 64;
let tokenService;
let refreshing;

export function bindAiTokenService(service) {
	tokenService = service;
}

async function refresh() {
	try {
		const response = await tokenService.fetch("http://ai-token/");
		if (!response.ok) {
			return;
		}
		const next = await response.json();
		if (typeof next?.token !== "string" || typeof next.refreshAt !== "number") {
			return;
		}
		credential = next;
		issued.add(next.token);
		if (issued.size > MAX_ISSUED_TOKENS) {
			issued.delete(issued.values().next().value);
		}
		if (typeof process !== "undefined" && process.env) {
			process.env.PLOY_AI_TOKEN = next.token;
		}
	} catch {
		// Keep the current token; the next invocation tries again.
	}
}

export async function currentAiToken() {
	if (tokenService && Date.now() >= credential.refreshAt) {
		refreshing ??= refresh().finally(() => {
			refreshing = undefined;
		});
		await refreshing;
	}
	return credential.token;
}

const platformFetch = globalThis.fetch;
if (typeof platformFetch === "function") {
	globalThis.fetch = async function fetch(input, init) {
		const url = input instanceof Request ? input.url : String(input);
		if (!url.startsWith("http://ai/")) {
			return await platformFetch.call(globalThis, input, init);
		}
		const request = new Request(input, init);
		const headers = new Headers(request.headers);
		const bearer = /^Bearer\\s+(.+)$/i.exec(headers.get("authorization") ?? "")?.[1]?.trim();
		const apiKey = headers.get("x-api-key")?.trim();
		const staleBearer = bearer !== undefined && issued.has(bearer);
		const staleApiKey = apiKey !== undefined && issued.has(apiKey);
		if (!staleBearer && !staleApiKey) {
			return await platformFetch.call(globalThis, request);
		}
		const token = await currentAiToken();
		if (staleBearer) {
			headers.set("authorization", "Bearer " + token);
		}
		if (staleApiKey) {
			headers.set("x-api-key", token);
		}
		return await platformFetch.call(globalThis, new Request(request, { headers }));
	};
}
`;
}
async function assetEntityTag(
	assetPath: string,
	strong: boolean,
): Promise<string> {
	// Immutable deployment keys identify exact bytes for raw assets (If-Range).
	// Use a weak validator when gzip and identity can share a key.
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(assetPath),
	);
	const hash = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return strong ? `"${hash}"` : `W/"${hash}"`;
}

function matchesAssetEntityTag(value: string | null, etag: string): boolean {
	if (value?.trim() === "*") {
		return true;
	}
	if (!value) {
		return false;
	}
	const opaqueTag = etag.startsWith("W/") ? etag.slice(2) : etag;
	// Commas inside an opaque tag are not list separators.
	for (const match of value.matchAll(
		/(?:^|,)\s*(?:W\/)?("[\x21\x23-\x7e\x80-\xff]*")\s*(?=,|$)/g,
	)) {
		if (match[1] === opaqueTag) {
			return true;
		}
	}
	return false;
}

async function serveStoredAsset(
	s3Client: Pick<S3mini, "getObjectResponse">,
	fsDir: string,
	filePath: string,
	request: Request,
	mode: AssetReadMode,
	status = 200,
	index: ReadonlySet<string> | null = null,
	rawStorage?: S3Client,
): Promise<Response | null> {
	if (index && !index.has(filePath)) {
		return null;
	}
	const assetPath = assetObjectKey(fsDir, filePath);
	if (!assetPath) {
		return null;
	}
	const etag = await assetEntityTag(assetPath, !!rawStorage);
	const notModified =
		status === 200 &&
		matchesAssetEntityTag(request.headers.get("If-None-Match"), etag);
	if (index && notModified) {
		return buildAssetResponse({ body: null }, filePath, 304, request, etag);
	}
	if (rawStorage) {
		return await serveRawAsset(
			rawStorage,
			assetPath,
			request,
			assetResponseHeaders(filePath, etag),
			notModified,
		).catch(assetReadFailure);
	}
	const asset = await fetchAssetFromS3(s3Client, assetPath, mode);
	if (!asset || asset instanceof Response) {
		return asset;
	}
	if (notModified || request.method === "HEAD") {
		await asset.body?.cancel();
		asset.body = null;
	}
	return buildAssetResponse(
		asset,
		filePath,
		notModified ? 304 : status,
		request,
		etag,
	);
}
