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
}

export interface TimerBinding {
	bindingName: string;
	timerId: string;
	timerName: string;
}

export interface AuthBinding {
	bindingName: string;
	databaseId: string;
	jwtSecret: string;
}

export interface ResolvedDeployment {
	projectId: string;
	deploymentId: string;
	projectKind: "static" | "dynamic";
	organizationId: string;
	environmentVariables?: Record<string, string>;
	databaseBindings?: DatabaseBinding[];
	queueBindings?: QueueBinding[];
	cacheBindings?: CacheBinding[];
	stateBindings?: StateBinding[];
	workflowBindings?: WorkflowBinding[];
	fsBindings?: FsBinding[];
	timerBindings?: TimerBinding[];
	authBinding?: AuthBinding;
	ai?: boolean;
	logLevel?: "trace" | "debug" | "info" | "warn" | "error";
}

// Timeout for internal deployment resolution calls (ms)
const RESOLVE_DEPLOYMENT_TIMEOUT_MS = 5_000;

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

export async function resolveDeployment(
	hostname: string,
	ployInternalService: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	},
): Promise<ResolvedDeployment | null> {
	// Send the full hostname to support both platform domains and custom domains
	const resolveResponse = await ployInternalService.fetch(
		`http://internal/deployment-resolver/resolve?url=${encodeURIComponent(hostname)}`,
		{ signal: AbortSignal.timeout(RESOLVE_DEPLOYMENT_TIMEOUT_MS) },
	);

	if (resolveResponse.status === 503) {
		throw createServiceUnavailableError("internal");
	}

	if (!resolveResponse.ok) {
		// eslint-disable-next-line no-console
		console.warn("Deployment not found", { hostname });
		return null;
	}

	const resp: unknown = await resolveResponse.json();
	return resp as ResolvedDeployment;
}
