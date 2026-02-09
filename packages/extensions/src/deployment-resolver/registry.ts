import { logger } from "@meetploy/logger";

import type { ResolvedDeployment } from "../types.js";
import type { DeploymentResolverPlugin } from "./types.js";

/**
 * Registry for deployment resolver plugins.
 * Plugins are sorted by priority (highest first) and called in order.
 */
class DeploymentResolverRegistry {
	private plugins: DeploymentResolverPlugin[] = [];
	private sorted = false;

	/**
	 * Register a new resolver plugin
	 */
	register(plugin: DeploymentResolverPlugin): void {
		this.plugins.push(plugin);
		this.sorted = false;
		logger.debug("Registered deployment resolver plugin", {
			name: plugin.name,
			priority: plugin.priority,
		});
	}

	/**
	 * Get all registered plugins (sorted by priority, highest first)
	 */
	getPlugins(): DeploymentResolverPlugin[] {
		if (!this.sorted) {
			this.plugins.sort((a, b) => b.priority - a.priority);
			this.sorted = true;
		}
		return this.plugins;
	}

	/**
	 * Resolve a hostname using registered plugins.
	 * Calls plugins in priority order until one returns a result.
	 */
	async resolve(hostname: string): Promise<ResolvedDeployment | null> {
		const plugins = this.getPlugins();

		for (const plugin of plugins) {
			try {
				const result = await plugin.resolve(hostname);
				if (result) {
					logger.debug("Deployment resolved", {
						hostname,
						resolvedBy: plugin.name,
						projectId: result.projectId,
						deploymentId: result.deploymentId,
					});
					return result;
				}
			} catch (error) {
				logger.error(
					`Deployment resolver plugin '${plugin.name}' threw an error`,
					error instanceof Error ? error : new Error(String(error)),
				);
				// Continue to next plugin on error
			}
		}

		return null;
	}

	/**
	 * Clear all registered plugins (for testing)
	 */
	clear(): void {
		this.plugins = [];
		this.sorted = false;
	}
}

// Singleton instance
export const deploymentResolverRegistry = new DeploymentResolverRegistry();
