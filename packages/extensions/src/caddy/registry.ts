import { logger } from "@meetploy/logger";

import type { CaddyVerifyResult } from "../types.js";
import type { CaddyVerifyPlugin } from "./types.js";

/**
 * Registry for Caddy verification plugins.
 * Plugins are sorted by priority (highest first) and called in order.
 */
class CaddyVerifyRegistry {
	private plugins: CaddyVerifyPlugin[] = [];
	private sorted = false;

	/**
	 * Register a new Caddy verify plugin
	 */
	register(plugin: CaddyVerifyPlugin): void {
		this.plugins.push(plugin);
		this.sorted = false;
		logger.debug("Registered Caddy verify plugin", {
			name: plugin.name,
			priority: plugin.priority,
		});
	}

	/**
	 * Get all registered plugins (sorted by priority, highest first)
	 */
	getPlugins(): CaddyVerifyPlugin[] {
		if (!this.sorted) {
			this.plugins.sort((a, b) => b.priority - a.priority);
			this.sorted = true;
		}
		return this.plugins;
	}

	/**
	 * Verify a domain using registered plugins.
	 * Calls plugins in priority order until one returns a result.
	 */
	async verify(domain: string): Promise<CaddyVerifyResult> {
		const plugins = this.getPlugins();

		for (const plugin of plugins) {
			try {
				const result = await plugin.verify(domain);
				if (result) {
					logger.debug("Caddy domain verified", {
						domain,
						verifiedBy: plugin.name,
						allowed: result.allowed,
					});
					return result;
				}
			} catch (error) {
				logger.error(
					`Caddy verify plugin '${plugin.name}' threw an error`,
					error instanceof Error ? error : new Error(String(error)),
				);
				// Continue to next plugin on error
			}
		}

		// No plugin approved the domain
		return {
			allowed: false,
			domain,
			message: "Domain not found in any registered domain source",
		};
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
export const caddyVerifyRegistry = new CaddyVerifyRegistry();
