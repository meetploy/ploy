import {
	EDGE_HEADER,
	GATEWAY_EDGE,
	getTrustedClientIpHeader,
	normalizeClientIp,
	withRequestId,
} from "@meetploy/shared";

interface Env {
	core: Fetcher;
	/**
	 * Opt-in for installations that run the Google load balancer edge. Off by
	 * default: a self-hosted Caddy does not strip X-Ploy-Edge, so trusting it
	 * would let clients choose their own client IP.
	 */
	PLOY_EDGE_GATEWAY_ENABLED?: string;
	/**
	 * Header the edge sets to the client address it observed (normally
	 * `X-Ploy-Client-IP`). Unset keeps whatever client IP headers the proxy sent.
	 */
	PLOY_CLIENT_IP_HEADER?: string;
}

interface Fetcher {
	fetch: (request: Request) => Promise<Response>;
}

// Response headers Caddy consumes for its access log and removes before the
// response leaves the edge. The Gateway cannot do that, so the handler does.
const EDGE_ONLY_RESPONSE_HEADERS = [
	"X-Ploy-Response-Source",
	"X-Ploy-Attempt-Id",
];

const NEXT_STATIC_PATH = /^\/_next\/static\//;
const STATIC_ASSET_PATH =
	/\.(?:js|css|jpg|jpeg|png|gif|webp|svg|ico|woff|woff2|ttf|eot|pdf)$/i;

/** The Cache-Control the Caddy edge sets on successful static responses. */
export function staticCacheControl(pathname: string): string | null {
	if (NEXT_STATIC_PATH.test(pathname)) {
		return "public, max-age=3600, s-maxage=14400, immutable";
	}
	if (STATIC_ASSET_PATH.test(pathname)) {
		return "public, max-age=3600, s-maxage=14400";
	}
	return null;
}

function finalizeGatewayResponse(
	request: Request,
	response: Response,
): Response {
	const result = new Response(response.body, response);
	for (const name of EDGE_ONLY_RESPONSE_HEADERS) {
		result.headers.delete(name);
	}
	if (response.status >= 200 && response.status < 300) {
		const cacheControl = staticCacheControl(new URL(request.url).pathname);
		if (cacheControl) {
			result.headers.set("Cache-Control", cacheControl);
		}
	}
	return result;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const headers = new Headers(request.headers);
		// Read before the reserved-header strip below. Where the Gateway edge is
		// enabled, its route always overwrites this header and the platform Caddy
		// removes it, so it cannot be forged.
		const viaGateway =
			env.PLOY_EDGE_GATEWAY_ENABLED === "true" &&
			headers.get(EDGE_HEADER) === GATEWAY_EDGE;
		const clientIpHeader = getTrustedClientIpHeader(env);
		const clientIp = clientIpHeader
			? normalizeClientIp(headers.get(clientIpHeader))
			: null;

		for (const name of Array.from(headers.keys())) {
			if (name.toLowerCase().startsWith("x-ploy-")) {
				headers.delete(name);
			}
		}

		if (clientIpHeader) {
			// Customer code and request logs read the conventional headers; give
			// them exactly the address the edge observed and nothing a client or
			// an intermediate proxy appended.
			headers.delete(clientIpHeader);
			headers.delete("X-Real-IP");
			headers.delete("X-Forwarded-For");
			if (clientIp) {
				headers.set("X-Real-IP", clientIp);
				headers.set("X-Forwarded-For", clientIp);
			}
		}

		if (viaGateway) {
			// Caddy mints a fresh request ID per request; behind the Gateway a
			// client-supplied one would otherwise be trusted.
			headers.delete("X-Request-Id");
		}

		const response = await env.core.fetch(
			withRequestId(new Request(request, { headers })),
		);

		return viaGateway ? finalizeGatewayResponse(request, response) : response;
	},
};
