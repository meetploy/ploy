import { logger } from "@ploy/logger/workerd";

export interface ResolvedDeployment {
	projectId: string;
	deploymentId: string;
}

export async function resolveDeployment(
	hostname: string,
	apiUrl: string,
): Promise<ResolvedDeployment | null> {
	const fullUrl = `https://${hostname}`;

	try {
		const resolveResponse = await fetch(
			`${apiUrl}/deployments/resolve?url=${encodeURIComponent(fullUrl)}`,
		);

		if (!resolveResponse.ok) {
			logger.warn("Deployment not found", { url: fullUrl });
			return null;
		}

		const resp = await resolveResponse.json();
		return resp as ResolvedDeployment;
	} catch (error) {
		console.log("resolveDeployment raw error:", error);
		logger.warn("Failed to resolve deployment", {
			url: fullUrl,
			error,
		});
		return null;
	}
}
