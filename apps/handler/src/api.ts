import { logger } from "@ploy/logger/workerd";

export interface ResolvedDeployment {
	projectId: string;
	deploymentId: string;
	projectKind: "static" | "dynamic";
	environmentVariables?: Record<string, string>;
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
		logger.warn("Deployment not found", { hostname });
		return null;
	}

	const resp = await resolveResponse.json();
	return resp as ResolvedDeployment;
}
