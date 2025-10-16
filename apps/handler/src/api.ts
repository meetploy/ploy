import { logger } from "@ploy/logger/workerd";

export interface ResolvedDeployment {
	projectId: string;
	deploymentId: string;
}

export async function resolveDeployment(
	hostname: string,
	ployInternalService: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	},
): Promise<ResolvedDeployment | null> {
	// Extract just the subdomain (e.g., "my-repo-123-abc1234" from "my-repo-123-abc1234.ploy.localtest.me")
	const subdomain = hostname.split(".")[0];

	const resolveResponse = await ployInternalService.fetch(
		`http://internal/deployment-resolver/resolve?url=${encodeURIComponent(subdomain)}`,
	);

	if (!resolveResponse.ok) {
		logger.warn("Deployment not found", { subdomain, hostname });
		return null;
	}

	const resp = await resolveResponse.json();
	return resp as ResolvedDeployment;
}
