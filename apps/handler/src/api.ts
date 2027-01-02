import {
	REQUEST_ID_HEADER,
	type RequestLogsSetting,
	type WorkerJobCpuLimitsMs,
} from "@meetploy/shared";

import { report } from "./report.js";

export interface DatabaseBinding {
	bindingName: string;
	databaseId: string;
}

export interface QueueBinding {
	bindingName: string;
	queueId: string;
	queueName: string;
}

export interface WorkflowBinding {
	bindingName: string;
	workflowId: string;
	workflowName: string;
}

export interface CacheBinding {
	bindingName: string;
	cacheId: string;
	cacheName: string;
}

export interface StateBinding {
	bindingName: string;
	stateId: string;
	stateName: string;
}

export interface FsBinding {
	bindingName: string;
	fsId: string;
	fsName: string;
	/** Largest object the binding accepts, in bytes; the default when unset. */
	maxObjectSize?: number | null;
}

export interface TimerBinding {
	bindingName: string;
	timerId: string;
	timerName: string;
}

export interface AuthBinding {
	bindingName: string;
	databaseId: string;
}

export interface EmailBinding {
	/** Null when the project only receives email. */
	bindingName: string | null;
}

export interface SandboxBinding {
	bindingName: string;
}

export interface ServiceBinding {
	bindingName: string;
	targetProjectId: string;
	targetDeploymentId: string;
	/** Production host of the target project, used for internal routing only. */
	targetHost: string;
}

export interface RedirectInstruction {
	/** Absolute http(s) base URL; the request path and query are appended. */
	url: string;
	statusCode: number;
}

export interface ResolvedDeployment {
	projectId: string;
	// Absent when the host redirects instead of serving a deployment.
	deploymentId?: string;
	/** The address serves this deployment for ever, as one of a commit does. */
	immutable?: boolean;
	projectKind?: "static" | "dynamic";
	/** Positive evidence from internal, never inferred from the project or the request. */
	deploymentKind?: "static" | "dynamic";
	// Only for unpinned requests on a mutable static host. Checked even on cache hits.
	staticAssetFallback?: { deploymentId: string; expiresAt: number };
	organizationId: string;
	building?: { buildUrl: string };
	redirect?: RedirectInstruction;
	environmentVariables?: Record<string, string>;
	databaseBindings?: DatabaseBinding[];
	queueBindings?: QueueBinding[];
	cacheBindings?: CacheBinding[];
	stateBindings?: StateBinding[];
	workflowBindings?: WorkflowBinding[];
	fsBindings?: FsBinding[];
	/**
	 * File Storage get() returns a string body, as it did before binary
	 * support; set for deployments built before then.
	 */
	fsStringBody?: boolean;
	timerBindings?: TimerBinding[];
	authBinding?: AuthBinding;
	emailBinding?: EmailBinding;
	sandboxBindings?: SandboxBinding[];
	serviceBindings?: ServiceBinding[];
	/** Declared service bindings without an eligible target. */
	unavailableServiceBindings?: string[];
	ai?: boolean;
	logLevel?: "trace" | "debug" | "info" | "warn" | "error";
	maxLogLineChars?: number;
	// CPU time one request may spend in the deployment's JavaScript. Enforced by
	// Ploy's workerd build; upstream workerd ignores it.
	cpuLimitMs?: number;
	// CPU time per background invocation. Absent from older resolvers, in which
	// case jobs fall back to the request limit; an absent kind has no limit.
	jobCpuLimitsMs?: WorkerJobCpuLimitsMs;
	// The organization is over its monthly allowance.
	usageLimited?: boolean;
	// The host requires a Ploy sign-in before it serves anything.
	accessProtection?: { signInUrl: string };
	// Absent from internal APIs that predate the setting.
	requestLogs?: RequestLogsSetting;
	// The setting may have changed since the internal API read it.
	requestLogsOutdated?: true;
	// Opt-in browser web analytics for the project.
	webAnalytics?: { siteToken: string; autoInject: boolean };
}

// Timeout for internal deployment resolution calls (ms)
const RESOLVE_DEPLOYMENT_TIMEOUT_MS = 5_000;

function getErrorDetail(error: unknown): string | undefined {
	if (error instanceof Error) {
		return error.message;
	}

	if (
		typeof error === "string" ||
		typeof error === "number" ||
		typeof error === "boolean" ||
		typeof error === "bigint"
	) {
		return String(error);
	}

	return undefined;
}

function createServiceUnavailableError(
	serviceName: string,
	error?: unknown,
): Error & { status: number; serviceName: string } {
	const detail = getErrorDetail(error);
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

function createResolveDeploymentError(
	hostname: string,
	internalUrl: string,
	timeoutMs: number,
	error: unknown,
): Error {
	const detail = getErrorDetail(error) ?? "Unknown error";
	return new Error(
		`Failed to resolve deployment for hostname ${hostname} via ${internalUrl} within ${String(timeoutMs)}ms: ${detail}`,
		{ cause: error },
	);
}

export async function resolveDeployment(
	hostname: string,
	ployInternalService: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	},
	pin?: string,
	trustedScope?: { projectId: string; deploymentId: string },
	requestId?: string,
): Promise<ResolvedDeployment | null> {
	// Send the full hostname to support both platform domains and custom domains.
	// Trusted asynchronous deliveries resolve directly from their persisted
	// project/deployment scope. Browser pins still use the host-constrained,
	// age-limited skew-protection path.
	const internalUrl = trustedScope
		? `http://internal/deployment-resolver/runtime/${encodeURIComponent(trustedScope.projectId)}/${encodeURIComponent(trustedScope.deploymentId)}?host=${encodeURIComponent(hostname)}`
		: `http://internal/deployment-resolver/resolve?url=${encodeURIComponent(hostname)}${pin ? `&pin=${encodeURIComponent(pin)}` : ""}`;
	let resolveResponse: Response;
	try {
		resolveResponse = await ployInternalService.fetch(internalUrl, {
			signal: AbortSignal.timeout(RESOLVE_DEPLOYMENT_TIMEOUT_MS),
			headers: requestId ? { [REQUEST_ID_HEADER]: requestId } : undefined,
		});
	} catch (error) {
		throw createResolveDeploymentError(
			hostname,
			internalUrl,
			RESOLVE_DEPLOYMENT_TIMEOUT_MS,
			error,
		);
	}

	if (resolveResponse.status === 503) {
		throw createServiceUnavailableError("internal");
	}

	if (!resolveResponse.ok) {
		report("warn", "Deployment not found", undefined, { hostname });
		return null;
	}

	const resp: unknown = await resolveResponse.json();
	return resp as ResolvedDeployment;
}
