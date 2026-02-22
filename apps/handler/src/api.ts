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

export interface AlarmBinding {
	bindingName: string;
	alarmId: string;
	alarmName: string;
}

export interface AuthBinding {
	bindingName: string;
	databaseId: string;
	jwtSecret: string;
}

export interface ExternalSecretInjectionRule {
	matchType: "host" | "domain";
	matchValue: string;
	injectionType: "header" | "query_param" | "body_param";
	injectionKey: string;
	injectionFormat?: string;
}

export interface ExternalSecretBinding {
	externalSecretId: string;
	decryptedValue: string;
	rules: ExternalSecretInjectionRule[];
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
	alarmBindings?: AlarmBinding[];
	authBinding?: AuthBinding;
	externalSecretBindings?: ExternalSecretBinding[];
	ai?: boolean;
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
	);

	if (!resolveResponse.ok) {
		// eslint-disable-next-line no-console
		console.warn("Deployment not found", { hostname });
		return null;
	}

	const resp: unknown = await resolveResponse.json();
	return resp as ResolvedDeployment;
}
