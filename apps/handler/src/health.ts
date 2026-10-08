const HEALTH_PATH = "/_ploy/health";

/**
 * Answer readiness/liveness probes at the ingress, without reaching the core
 * worker, so probes stay fast and independent of Host-header routing.
 */
export function healthResponse(request: Request): Response | null {
	return new URL(request.url).pathname === HEALTH_PATH
		? new Response("OK")
		: null;
}
