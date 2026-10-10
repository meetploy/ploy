// Capability-scoped platform service bindings for customer workers.
//
// A dynamic worker's wrapper and the customer's code share one isolate, so any
// binding placed on the worker's env must be treated as reachable by customer
// code. Instead of handing the isolate the raw `db`, `broker`, `internal`, or
// `primary` services (which accept any database, resource, or host), the
// handler binds a loopback entrypoint whose props pin the only runtime paths
// that deployment may call. The props are fixed by the trusted handler when the
// worker is loaded; nothing inside the isolate can widen them.

export type ScopedServiceName = "db" | "broker" | "internal" | "primary";

export interface ScopedServiceProps {
	service: ScopedServiceName;
	/** Pathnames the worker may call exactly. */
	paths?: string[];
	/** Path prefixes (ending in "/") the worker may call below. */
	prefixes?: string[];
	/** Headers forced onto every forwarded request; other X-Ploy-* headers are removed. */
	headers?: Record<string, string>;
}

export interface ScopedServiceTargets {
	db: Fetcher;
	broker: Fetcher;
	internal: Fetcher;
	primary: Fetcher;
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
	hasAssetsBinding: boolean;
}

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

export function authRuntimePath(
	projectId: string,
	deploymentId: string,
): string {
	return `/runtime/${encode(projectId)}/${encode(deploymentId)}/auth/`;
}

export function runtimeServiceScopes(
	config: RuntimeScopeConfig,
): Partial<Record<ScopedServiceName, ScopedServiceProps>> {
	const scopes: Partial<Record<ScopedServiceName, ScopedServiceProps>> = {};
	if (config.databaseIds.length > 0) {
		scopes.db = {
			service: "db",
			paths: config.databaseIds.map((databaseId) =>
				databaseRuntimePath(config.organizationId, databaseId),
			),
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
	if (config.hasAuthBinding) {
		scopes.internal = {
			service: "internal",
			prefixes: [authRuntimePath(config.projectId, config.deploymentId)],
		};
	}
	if (config.hasAssetsBinding) {
		scopes.primary = {
			service: "primary",
			prefixes: ["/"],
			headers: { "X-Ploy-Asset-Fetch": config.deploymentId },
		};
	}
	return scopes;
}

export function isScopedPathAllowed(
	props: ScopedServiceProps,
	pathname: string,
): boolean {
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

export function scopeServiceRequest(
	request: Request,
	props: ScopedServiceProps,
): Request | null {
	const url = new URL(request.url);
	if (!isScopedPathAllowed(props, url.pathname)) {
		return null;
	}
	if (!props.headers) {
		return request;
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
	const target = props ? targets[props.service] : undefined;
	const scoped = props && target ? scopeServiceRequest(request, props) : null;
	if (!scoped || !target) {
		return new Response(
			JSON.stringify({
				success: false,
				error: "Platform service path is outside this deployment's scope",
			}),
			{ status: 403, headers: { "Content-Type": "application/json" } },
		);
	}
	return await target.fetch(scoped);
}
