/**
 * Public edge conventions shared by the API, handler and certificate sync.
 *
 * Customers point their domains at a dedicated CNAME target (for example
 * `edge.meetploy.app`) instead of the platform apex. That one record decides
 * where custom-domain traffic lands, independently of the marketing redirect on
 * the apex and of platform deployment subdomains.
 */

/**
 * Request header the edge sets to identify itself to the handler. The Gateway
 * route always overwrites it with {@link GATEWAY_EDGE}; Caddy strips it, so a
 * missing header means the request came through Caddy.
 */
export const EDGE_HEADER = "X-Ploy-Edge";

/** {@link EDGE_HEADER} value for requests from the Google load balancer. */
export const GATEWAY_EDGE = "gclb";

export interface EdgeEnv {
	CUSTOM_DOMAIN?: string;
	PLOY_EDGE_CNAME_TARGET?: string;
	[name: string]: string | undefined;
}

/** The platform domain deployment URLs live under. */
export function getPlatformDomain(env: EdgeEnv): string {
	return env.CUSTOM_DOMAIN || "ploy.localtest.me";
}

/** The hostname customers point their custom domains at with a CNAME. */
export function getEdgeCnameTarget(env: EdgeEnv): string {
	return env.PLOY_EDGE_CNAME_TARGET || getPlatformDomain(env);
}

/**
 * Every CNAME target that routes to the edge. The platform apex stays valid so
 * domains configured before the dedicated target existed keep working.
 */
export function getEdgeCnameTargets(env: EdgeEnv): string[] {
	return [...new Set([getEdgeCnameTarget(env), getPlatformDomain(env)])];
}

// `edge` plus `edge-1` … `edge-99` for future edge shards. Generated project
// URLs always end in a three-digit number, so they never collide with these.
const RESERVED_DEPLOYMENT_SUBDOMAIN = /^edge(-[1-9][0-9]?)?$/;

/**
 * Whether a project deployment subdomain is reserved for platform hostnames,
 * which would otherwise be shadowed by a project of the same name.
 */
export function isReservedDeploymentSubdomain(subdomain: string): boolean {
	return RESERVED_DEPLOYMENT_SUBDOMAIN.test(subdomain.toLowerCase());
}
