import type { ResolvedDeployment } from "../types.js";

/**
 * Plugin interface for deployment resolution strategies.
 *
 * Plugins are called in priority order (highest first) until one returns
 * a result. Return null to pass to the next resolver.
 */
export interface DeploymentResolverPlugin {
	/**
	 * Unique name for this resolver (for logging/debugging)
	 */
	name: string;

	/**
	 * Priority determines call order. Higher = checked first.
	 * Recommended ranges:
	 * - 100+: Custom domains (highest priority)
	 * - 50-99: Organization domains
	 * - 0-49: Platform domains (default)
	 */
	priority: number;

	/**
	 * Attempt to resolve a hostname to a deployment.
	 * Return null if this resolver doesn't handle this hostname.
	 */
	resolve(hostname: string): Promise<ResolvedDeployment | null>;
}
