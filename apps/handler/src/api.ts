import { createStaleWhileRevalidateCache } from "stale-while-revalidate-cache";

import { logger } from "@ploy/logger/workerd";

export interface ResolvedDeployment {
	projectId: string;
	deploymentId: string;
}

const storage = new Map<string, string>();

const deploymentCache = createStaleWhileRevalidateCache({
	storage: {
		getItem: (key: string) => storage.get(key),
		setItem: (key: string, value: string) => {
			storage.set(key, value);
		},
	},
	minTimeToStale: 30_000,
	maxTimeToLive: 60_000,
	serialize: JSON.stringify,
	deserialize: JSON.parse,
});

async function fetchDeployment(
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
		logger.warn("Failed to resolve deployment", {
			url: fullUrl,
			error,
		});
		return null;
	}
}

export async function resolveDeployment(
	hostname: string,
	apiUrl: string,
): Promise<ResolvedDeployment | null> {
	const result = await deploymentCache(hostname, () =>
		fetchDeployment(hostname, apiUrl),
	);
	return result.value;
}
