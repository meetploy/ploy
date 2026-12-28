// Capability-scoped platform service bindings for customer workers.
//
// A dynamic worker's wrapper and the customer's code share one isolate, so any
// binding placed on the worker's env must be treated as reachable by customer
// code. Instead of handing the isolate the raw `db`, `broker`, `internal`, or
// `primary` services (which accept any database, resource, or host), the
// handler binds a loopback entrypoint whose props pin the only runtime paths
// that deployment may call. The props are fixed by the trusted handler when the
// worker is loaded; nothing inside the isolate can widen them.

import {
	AI_TOKEN_TTL_MS,
	REQUEST_ID_HEADER,
	REQUEST_LOGS_HEADER,
	createAIToken,
	createSandboxToken,
	SANDBOX_TOKEN_TTL_MS,
} from "@meetploy/shared";

import {
	fsRuntimePath,
	type FsScope,
	type FsStorageScope,
} from "./file-storage.js";
import { serviceCallerHeaders } from "./request-logs.js";

export type ScopedServiceName =
	| "db"
	| "broker"
	| "internal"
	| "primary"
	| "sandbox"
	| "fs";

export interface ScopedServiceProps {
	service: ScopedServiceName;
	/** Pathnames the worker may call exactly. */
	paths?: string[];
	/** Path prefixes (ending in "/") the worker may call below. */
	prefixes?: string[];
	/** Set while request logs of the project are off. */
	requestLogs?: "off";
	/** Headers forced onto every forwarded request; other X-Ploy-* headers are removed. */
	headers?: Record<string, string>;
	/** Project whose worker holds this binding; pins the call's CPU time to it. */
	projectId?: string;
	/** Deployment whose worker holds this binding; pins failure evidence to it. */
	deploymentId?: string;
	/**
	 * Scope the handler signs into the sandbox token it attaches to each call,
	 * so the loaded worker never holds a token that can expire.
	 */
	sandboxScope?: SandboxScope;
	/** File storages the handler serves itself instead of forwarding. */
	fs?: FsScope;
}

export interface SandboxScope {
	organizationId: string;
	projectId: string;
	deploymentId: string;
}

export interface ScopedServiceTargets {
	db: Fetcher;
	broker: Fetcher;
	internal: Fetcher;
	primary: Fetcher;
	sandbox: Fetcher;
}

interface Fetcher {
	fetch: (request: Request) => Promise<Response>;
}

export interface RuntimeScopeConfig {
	organizationId: string;
	projectId: string;
	deploymentId: string;
	databaseIds: string[];
	brokerResources: {
		type: "queue" | "cache" | "state" | "fs" | "workflow" | "timer";
		id: string;
		name: string;
	}[];
	hasAuthBinding: boolean;
	hasEmailBinding: boolean;
	hasAssetsBinding: boolean;
	hasSandboxBindings?: boolean;
	fileStorages?: FsStorageScope[];
	/** The deployment opted into the Next.js ISR cache (`nextjs.cache: isr`). */
	nextjsCache?: boolean;
}

/** The private loopbacks a worker's env may hold, keyed by scope. */
export type RuntimeServiceScope = ScopedServiceName | "nextjsCache";

const encode = encodeURIComponent;

export function databaseRuntimePath(
	organizationId: string,
	databaseId: string,
): string {
	return `/runtime/${encode(organizationId)}/${encode(databaseId)}`;
}

export function brokerRuntimePath(
	organizationId: string,
	projectId: string,
	deploymentId: string,
	resourceType: string,
	resourceId: string,
	resourceName: string,
): string {
	return `/runtime/${encode(organizationId)}/${encode(projectId)}/${encode(deploymentId)}/${resourceType}/${encode(resourceId)}/${encode(resourceName)}/`;
}

/**
 * Broker prefix of a deployment's Next.js ISR cache. The project id doubles
 * as the resource id, so the broker can check the path names one project.
 */
export function nextjsCacheRuntimePath(
	organizationId: string,
	projectId: string,
	deploymentId: string,
): string {
	return brokerRuntimePath(
		organizationId,
		projectId,
		deploymentId,
		"nextjs-cache",
		projectId,
		"isr",
	);
}

export function authRuntimePath(
	projectId: string,
	deploymentId: string,
): string {
	return `/runtime/${encode(projectId)}/${encode(deploymentId)}/auth/`;
}

export function emailRuntimePath(
	projectId: string,
	deploymentId: string,
): string {
	return `/runtime/${encode(projectId)}/${encode(deploymentId)}/email/`;
}

export function runtimeServiceScopes(
	config: RuntimeScopeConfig,
): Partial<Record<RuntimeServiceScope, ScopedServiceProps>> {
	const scopes: Partial<Record<RuntimeServiceScope, ScopedServiceProps>> = {};
	if (config.databaseIds.length > 0) {
		scopes.db = {
			service: "db",
			paths: config.databaseIds.map((databaseId) =>
				databaseRuntimePath(config.organizationId, databaseId),
			),
			deploymentId: config.deploymentId,
		};
	}
	if (config.brokerResources.length > 0) {
		scopes.broker = {
			service: "broker",
			prefixes: config.brokerResources.map((resource) =>
				brokerRuntimePath(
					config.organizationId,
					config.projectId,
					config.deploymentId,
					resource.type,
					resource.id,
					resource.name,
				),
			),
		};
	}
	const internalPrefixes = [
		...(config.hasAuthBinding
			? [authRuntimePath(config.projectId, config.deploymentId)]
			: []),
		...(config.hasEmailBinding
			? [emailRuntimePath(config.projectId, config.deploymentId)]
			: []),
	];
	if (internalPrefixes.length > 0) {
		scopes.internal = { service: "internal", prefixes: internalPrefixes };
	}
	if (config.hasAssetsBinding) {
		scopes.primary = {
			service: "primary",
			prefixes: ["/"],
			// The worker chooses X-Ploy-Host, so the primary handler checks that
			// the host it asks for belongs to this project.
			headers: {
				"X-Ploy-Asset-Fetch": config.deploymentId,
				"X-Ploy-Asset-Project": config.projectId,
			},
		};
	}
	if (config.fileStorages && config.fileStorages.length > 0) {
		scopes.fs = {
			service: "fs",
			prefixes: config.fileStorages.map((storage) =>
				fsRuntimePath(storage.fsId),
			),
			fs: {
				organizationId: config.organizationId,
				storages: config.fileStorages,
			},
		};
	}
	if (config.hasSandboxBindings) {
		scopes.sandbox = {
			service: "sandbox",
			prefixes: ["/v1/sandboxes/"],
			sandboxScope: {
				organizationId: config.organizationId,
				projectId: config.projectId,
				deploymentId: config.deploymentId,
			},
		};
	}
	// A loopback of its own rather than another broker prefix, so the ISR
	// cache binding exists only for deployments that opted in.
	if (config.nextjsCache) {
		scopes.nextjsCache = {
			service: "broker",
			prefixes: [
				nextjsCacheRuntimePath(
					config.organizationId,
					config.projectId,
					config.deploymentId,
				),
			],
		};
	}
	return scopes;
}

export function isScopedPathAllowed(
	props: ScopedServiceProps,
	pathname: string,
): boolean {
	if (props.service === "internal") {
		try {
			if (/\/auth\/analytics(?:\/|$)/.test(decodeURIComponent(pathname))) {
				return false;
			}
		} catch {
			return false;
		}
	}
	if (props.paths?.includes(pathname)) {
		return true;
	}
	return (
		props.prefixes?.some(
			(prefix) => prefix.endsWith("/") && pathname.startsWith(prefix),
		) ?? false
	);
}

// Correlation IDs only; they convey no access rights.
const PRESERVED_PRIMARY_HEADERS = new Set(["x-ploy-host", "x-ploy-attempt-id"]);

// Set by `authProxyHeaders` on public traffic; they vouch for the address.
const EDGE_AUTH_HEADERS = ["X-Ploy-Client-Ip", "X-Ploy-Auth-Transport"];

/** Worker code must not pass an auth request off as one the edge proxied. */
function withoutEdgeAuthHeaders(request: Request): Request {
	if (!EDGE_AUTH_HEADERS.some((name) => request.headers.has(name))) {
		return request;
	}
	const headers = new Headers(request.headers);
	for (const name of EDGE_AUTH_HEADERS) {
		headers.delete(name);
	}
	return new Request(request, { headers });
}

export function scopeServiceRequest(
	request: Request,
	props: ScopedServiceProps,
): Request | null {
	const url = new URL(request.url);
	if (!isScopedPathAllowed(props, url.pathname)) {
		return null;
	}
	if (!props.headers) {
		return props.service === "internal"
			? withoutEdgeAuthHeaders(request)
			: request;
	}
	const headers = new Headers(request.headers);
	for (const name of Array.from(headers.keys())) {
		if (
			name.toLowerCase().startsWith("x-ploy-") &&
			!PRESERVED_PRIMARY_HEADERS.has(name.toLowerCase())
		) {
			headers.delete(name);
		}
	}
	for (const [name, value] of Object.entries(props.headers)) {
		headers.set(name, value);
	}
	return new Request(request, { headers });
}

export async function fetchScopedService(
	request: Request,
	targets: ScopedServiceTargets,
	props: ScopedServiceProps | undefined,
): Promise<Response> {
	const target =
		props && props.service !== "fs" ? targets[props.service] : undefined;
	const allowed = props && target ? scopeServiceRequest(request, props) : null;
	if (!allowed || !target) {
		return new Response(
			JSON.stringify({
				success: false,
				error: "Platform service path is outside this deployment's scope",
			}),
			{ status: 403, headers: { "Content-Type": "application/json" } },
		);
	}
	// The setting can also be unknown for a single request. Its wrapper passes
	// that on, which can only hide the call further.
	const hidden =
		props?.requestLogs === "off" || request.headers.has(REQUEST_LOGS_HEADER);
	const scoped = hidden
		? new Request(allowed, {
				headers: serviceCallerHeaders(allowed.headers, "off"),
			})
		: allowed;
	if (props?.sandboxScope) {
		const headers = new Headers(scoped.headers);
		headers.set(
			"Authorization",
			`Bearer ${await sandboxScopeToken(props.sandboxScope)}`,
		);
		return await target.fetch(new Request(scoped, { headers }));
	}
	return await target.fetch(scoped);
}

/** A signed token and the time after which callers should use a newer one. */
export interface ScopeCredential {
	token: string;
	refreshAt: number;
}

const MAX_CACHED_SCOPE_TOKENS = 1024;

/**
 * Signs tokens for a scope and reuses each for half its lifetime, so every
 * token handed out has at least half its lifetime left.
 */
function scopeTokenCache<Scope>(
	ttlMs: number,
	key: (scope: Scope) => string,
	sign: (scope: Scope) => Promise<string>,
): (scope: Scope, now?: number) => Promise<ScopeCredential> {
	const credentials = new Map<string, ScopeCredential>();
	return async (scope, now = Date.now()) => {
		const cacheKey = key(scope);
		const cached = credentials.get(cacheKey);
		if (cached && cached.refreshAt > now) {
			return cached;
		}
		const credential = {
			token: await sign(scope),
			refreshAt: now + ttlMs / 2,
		};
		if (credentials.size >= MAX_CACHED_SCOPE_TOKENS) {
			credentials.clear();
		}
		credentials.set(cacheKey, credential);
		return credential;
	};
}

const sandboxCredential = scopeTokenCache<SandboxScope>(
	SANDBOX_TOKEN_TTL_MS,
	(scope) => `${scope.organizationId}/${scope.projectId}/${scope.deploymentId}`,
	(scope) =>
		createSandboxToken(
			scope.organizationId,
			scope.projectId,
			scope.deploymentId,
		),
);

/** Signed token for a sandbox scope; see {@link scopeTokenCache}. */
export async function sandboxScopeToken(
	scope: SandboxScope,
	now = Date.now(),
): Promise<string> {
	return (await sandboxCredential(scope, now)).token;
}

/** Deployment a worker's AI token is signed for. */
export interface AiTokenScope {
	projectId: string;
	deploymentId: string;
}

/**
 * Handler entrypoint that hands an AI-enabled worker a current AI token for its
 * own deployment, pinned by props. The worker's runtime asks for one whenever
 * its token passes half its lifetime, so the loaded worker never has to be
 * reloaded to stay authorized.
 */
export const AI_TOKEN_ENTRYPOINT = "PloyAiTokenService";

/**
 * Entrypoint the internet requests of a worker pass through while request logs
 * of its project are off. Tail events with it are not requests to a deployment.
 */
export const ANONYMOUS_OUTBOUND_ENTRYPOINT = "PloyAnonymousOutbound";

/** AI token for a deployment; see {@link scopeTokenCache}. */
export const aiScopeCredential = scopeTokenCache<AiTokenScope>(
	AI_TOKEN_TTL_MS,
	(scope) => `${scope.projectId}/${scope.deploymentId}`,
	(scope) => createAIToken(scope.projectId, scope.deploymentId),
);

/** Handler entrypoint that serves a worker's calls to platform services. */
export const SCOPED_SERVICE_ENTRYPOINT = "PloyScopedService";

/** Handler entrypoint that serves service-binding calls. */
export const SERVICE_ENTRYPOINT = "PloyDeploymentService";

/**
 * Console marker {@link SERVICE_ENTRYPOINT} logs for the tail worker. The tail
 * sees the request exactly as the calling worker built it, so its headers are
 * customer-controlled; the marker carries what the handler pinned instead.
 */
export const SERVICE_CALL_MARKER = "__ployServiceCall";

export interface ServiceCallMarker {
	requestId: string;
	deploymentId: string;
	host: string;
	callerDeploymentId: string;
}

/** Depth of the service-binding chain that produced a request. */
export const SERVICE_DEPTH_HEADER = "X-Ploy-Service-Depth";

/** Deployment that invoked a service binding; correlation only. */
export const SERVICE_CALLER_HEADER = "X-Ploy-Service-Caller";

/**
 * Service bindings may chain (A -> B -> C). Beyond this depth the handler
 * refuses the request, so a binding cycle fails fast with a 508.
 */
export const MAX_SERVICE_DEPTH = 8;

/**
 * Service-binding calls one organization may have in flight on this handler.
 * The chain depth reaches the handler through the calling worker, which could
 * reset it, so this cap is what bounds a cycle that dodges the depth check.
 */
export const MAX_IN_FLIGHT_SERVICE_CALLS = 512;

const inFlightServiceCalls = new Map<string, number>();

/**
 * Takes one of an organization's in-flight service-call slots, or returns
 * null when all are taken. Call the returned function once the call is done.
 */
export function acquireServiceCallSlot(
	organizationId: string,
	limit = MAX_IN_FLIGHT_SERVICE_CALLS,
): (() => void) | null {
	const inFlight = inFlightServiceCalls.get(organizationId) ?? 0;
	if (inFlight >= limit) {
		return null;
	}
	inFlightServiceCalls.set(organizationId, inFlight + 1);
	let released = false;
	return () => {
		if (released) {
			return;
		}
		released = true;
		const remaining = (inFlightServiceCalls.get(organizationId) ?? 1) - 1;
		if (remaining > 0) {
			inFlightServiceCalls.set(organizationId, remaining);
		} else {
			inFlightServiceCalls.delete(organizationId);
		}
	};
}

/**
 * Props the handler pins onto a deployment service binding when it loads a
 * worker. Customer code holds only a facade over the resulting fetcher, so
 * the target deployment is fixed by trusted configuration.
 */
export interface DeploymentServiceProps {
	bindingName: string;
	targetProjectId: string;
	targetDeploymentId: string;
	targetHost: string;
	callerProjectId: string;
	callerDeploymentId: string;
	/**
	 * Organization of the caller when its worker was loaded. The target is
	 * checked against it again on every call, so a binding never outlives a
	 * project moving to another organization by more than a resolver refresh.
	 */
	callerOrganizationId: string;
}

/**
 * Host the Next.js ISR self-binding addresses. It resolves to no project, so
 * the runtime resolver serves the pinned deployment by its ids alone.
 */
export const NEXTJS_SELF_HOST = "nextjs-revalidate.ploy.internal";

/**
 * Props of a `nextjs.cache: isr` worker's private binding to its own
 * deployment, used for background revalidation. Caller and target are the
 * same deployment, so the binding grants nothing the worker does not have.
 */
export function nextjsSelfServiceProps(
	organizationId: string,
	projectId: string,
	deploymentId: string,
): DeploymentServiceProps {
	return {
		bindingName: "__ployNextSelf",
		targetProjectId: projectId,
		targetDeploymentId: deploymentId,
		targetHost: NEXTJS_SELF_HOST,
		callerProjectId: projectId,
		callerDeploymentId: deploymentId,
		callerOrganizationId: organizationId,
	};
}

/**
 * How many service bindings the invocation behind a request already passed
 * through. The handler sets it on each call it scopes; the service runtime
 * copies it from the invocation onto the calls that invocation makes. It is
 * not pinned in the binding's props, because a cached worker serves
 * invocations at every depth: {@link MAX_IN_FLIGHT_SERVICE_CALLS} bounds a
 * worker that resets it.
 */
export function serviceInvocationDepth(request: Request): number {
	const raw = request.headers.get(SERVICE_DEPTH_HEADER);
	const parsed = raw === null ? 0 : Number(raw);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Rewrites a customer request so the handler serves it as the target
 * deployment: the caller's own `X-Ploy-*` headers and skew pin are dropped,
 * and the trusted scope of the binding's target is forced on. The request
 * never leaves the handler, so the host here only selects which deployment
 * the pipeline resolves. The call gets its own request ID, so a forwarded
 * request is not logged and correlated as the caller's.
 */
export function scopeDeploymentRequest(
	request: Request,
	props: DeploymentServiceProps,
	depth: number,
	requestId: string,
): Request {
	const url = new URL(request.url);
	url.protocol = "http:";
	url.host = props.targetHost;
	// The caller must not choose which deployment of the target answers.
	url.searchParams.delete("dpl");

	const headers = new Headers(request.headers);
	for (const name of Array.from(headers.keys())) {
		if (name.toLowerCase().startsWith("x-ploy-")) {
			headers.delete(name);
		}
	}
	headers.delete("x-deployment-id");
	headers.set(REQUEST_ID_HEADER, requestId);
	headers.set("X-Ploy-Trusted-Internal", "true");
	headers.set("X-Ploy-Host", props.targetHost);
	headers.set("X-Ploy-Project-Id", props.targetProjectId);
	headers.set("X-Ploy-Deployment-Id", props.targetDeploymentId);
	headers.set(SERVICE_DEPTH_HEADER, String(depth + 1));
	headers.set(SERVICE_CALLER_HEADER, props.callerDeploymentId);

	return new Request(url.toString(), {
		method: request.method,
		headers,
		body: request.body,
		redirect: request.redirect,
		...(request.body ? { duplex: "half" } : {}),
	} as RequestInit);
}
