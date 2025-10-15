import { logger } from "@ploy/logger/workerd";

export interface ResolvedDeployment {
	projectId: string;
	deploymentId: string;
}

export async function resolveDeployment(
	hostname: string,
	deploymentResolverUrl: string,
): Promise<ResolvedDeployment | null> {
	// Extract just the subdomain (e.g., "my-repo-123-abc1234" from "my-repo-123-abc1234.ploy.localtest.me")
	const subdomain = hostname.split(".")[0];

	try {
		const resolveResponse = await fetch(
			`${deploymentResolverUrl}/deployment-resolver/resolve?url=${encodeURIComponent(subdomain)}`,
		);

		if (!resolveResponse.ok) {
			logger.warn("Deployment not found", { subdomain, hostname });
			return null;
		}

		const resp = await resolveResponse.json();
		return resp as ResolvedDeployment;
	} catch (error) {
		console.log("resolveDeployment raw error:", error);
		logger.warn("Failed to resolve deployment", {
			subdomain,
			hostname,
			error,
		});
		return null;
	}
}
