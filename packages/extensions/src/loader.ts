import { logger } from "@meetploy/logger";

import { apiRoutesRegistry } from "./api-routes/registry.js";
import { caddyVerifyRegistry } from "./caddy/registry.js";
import { deploymentResolverRegistry } from "./deployment-resolver/registry.js";

export interface PluginRegistries {
	deploymentResolver: typeof deploymentResolverRegistry;
	apiRoutes: typeof apiRoutesRegistry;
	caddyVerify: typeof caddyVerifyRegistry;
}

export interface PluginModule {
	register(registries: PluginRegistries): void | Promise<void>;
}

let pluginsLoaded = false;

/**
 * Load plugins from optional private package.
 *
 * This function attempts to import '@ploy-private/plugins' which provides
 * additional functionality for SaaS deployments (custom domains, organization
 * domains, DNS management, etc.).
 *
 * In self-hosted deployments where the private package is not installed,
 * this will silently skip loading and the platform will run with default
 * functionality (platform domains only).
 */
export async function loadPlugins(): Promise<void> {
	if (pluginsLoaded) {
		logger.debug("Plugins already loaded, skipping");
		return;
	}

	const registries: PluginRegistries = {
		deploymentResolver: deploymentResolverRegistry,
		apiRoutes: apiRoutesRegistry,
		caddyVerify: caddyVerifyRegistry,
	};

	// Try to load private plugins package
	// Use a variable to prevent TypeScript from analyzing the import at compile time
	const privatePluginsModuleName = "@ploy-private/plugins";
	try {
		// Dynamic import - will fail if package is not installed
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const privatePlugins = (await import(privatePluginsModuleName)) as any;

		if (typeof privatePlugins.register === "function") {
			await privatePlugins.register(registries);
			logger.info("Loaded private plugins successfully");
		} else {
			logger.warn(
				"Private plugins package found but does not export a register function",
			);
		}
	} catch (error) {
		// This is expected in self-hosted deployments
		if (
			error instanceof Error &&
			(error.message.includes("Cannot find module") ||
				error.message.includes("Cannot find package"))
		) {
			logger.info(
				"Running in self-host mode (no private plugins package found)",
			);
		} else {
			// Unexpected error - log it but don't fail
			logger.warn("Failed to load private plugins", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	pluginsLoaded = true;
}

/**
 * Check if plugins have been loaded
 */
export function arePluginsLoaded(): boolean {
	return pluginsLoaded;
}

/**
 * Reset plugin loading state (for testing)
 */
export function resetPluginLoader(): void {
	pluginsLoaded = false;
	deploymentResolverRegistry.clear();
	apiRoutesRegistry.clear();
	caddyVerifyRegistry.clear();
}
