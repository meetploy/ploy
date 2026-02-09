import { HTTPException } from "hono/http-exception";

import { getSWRCache } from "@meetploy/cache";
import {
	deploymentResolverRegistry,
	loadPlugins,
	platformDomainResolver,
	type ResolvedDeployment,
} from "@meetploy/extensions";

// Re-export the type for backwards compatibility
export type { ResolvedDeployment };

// Track if we've initialized
let initialized = false;

async function ensureInitialized(): Promise<void> {
	if (initialized) {
		return;
	}

	// Register the default platform domain resolver
	deploymentResolverRegistry.register(platformDomainResolver);

	// Load any private plugins (custom domains, org domains, etc.)
	await loadPlugins();

	initialized = true;
}

async function resolveDeploymentUncached(
	url: string,
): Promise<ResolvedDeployment> {
	await ensureInitialized();

	const result = await deploymentResolverRegistry.resolve(url);

	if (!result) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	return result;
}

export async function resolveDeployment(
	url: string,
): Promise<ResolvedDeployment> {
	try {
		const _ = new URL("https://" + url);
	} catch {
		throw new HTTPException(400, {
			message: "Invalid URL for resolve deployment, expects hostname",
		});
	}

	// Disable caching in E2E tests to ensure fresh data
	if (process.env.E2E_TEST === "true") {
		return await resolveDeploymentUncached(url);
	}

	// Cache durations are configurable via environment variables
	const freshSeconds = process.env.DEPLOYMENT_RESOLVER_FRESH_SECONDS
		? Number(process.env.DEPLOYMENT_RESOLVER_FRESH_SECONDS)
		: 10;
	const staleSeconds = process.env.DEPLOYMENT_RESOLVER_STALE_SECONDS
		? Number(process.env.DEPLOYMENT_RESOLVER_STALE_SECONDS)
		: 20;

	return await getSWRCache(
		`deployment-resolver:${url.toLowerCase()}`,
		() => resolveDeploymentUncached(url),
		{
			freshSeconds,
			staleSeconds,
		},
	);
}
