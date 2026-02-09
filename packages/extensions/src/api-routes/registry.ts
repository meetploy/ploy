import { logger } from "@meetploy/logger";

import type { ApiRoutesPlugin } from "./types.js";

/**
 * Registry for API route plugins.
 */
class ApiRoutesRegistry {
	private plugins: ApiRoutesPlugin[] = [];
	private applied = false;

	/**
	 * Register a new API routes plugin
	 */
	register(plugin: ApiRoutesPlugin): void {
		if (this.applied) {
			logger.warn(
				"API routes plugin registered after apply() was called - it will not be loaded",
				{ name: plugin.name },
			);
			return;
		}
		this.plugins.push(plugin);
		logger.debug("Registered API routes plugin", { name: plugin.name });
	}

	/**
	 * Apply all registered plugins to the Hono app.
	 * Should only be called once during app initialization.
	 */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	apply(app: any): void {
		if (this.applied) {
			logger.warn("API routes plugins already applied, skipping");
			return;
		}

		for (const plugin of this.plugins) {
			try {
				plugin.register(app);
				logger.debug("Applied API routes plugin", { name: plugin.name });
			} catch (error) {
				logger.error(
					`API routes plugin '${plugin.name}' threw an error during registration`,
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		}

		this.applied = true;
	}

	/**
	 * Get all registered plugins
	 */
	getPlugins(): ApiRoutesPlugin[] {
		return this.plugins;
	}

	/**
	 * Clear all registered plugins (for testing)
	 */
	clear(): void {
		this.plugins = [];
		this.applied = false;
	}
}

// Singleton instance
export const apiRoutesRegistry = new ApiRoutesRegistry();
