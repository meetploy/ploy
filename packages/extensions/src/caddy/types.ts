import type { CaddyVerifyResult } from "../types.js";

/**
 * Plugin interface for Caddy domain verification.
 *
 * Plugins determine whether a domain should be allowed for
 * automatic TLS certificate issuance. Used for custom domains
 * and organization-managed domains.
 */
export interface CaddyVerifyPlugin {
	/**
	 * Unique name for this verifier (for logging/debugging)
	 */
	name: string;

	/**
	 * Priority determines call order. Higher = checked first.
	 */
	priority: number;

	/**
	 * Check if a domain should be allowed for certificate issuance.
	 * Return a CaddyVerifyResult with allowed=true if this plugin
	 * approves the domain, or null to pass to the next plugin.
	 */
	verify(domain: string): Promise<CaddyVerifyResult | null>;
}
