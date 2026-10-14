import {
	getTrustedClientIpHeader,
	normalizeClientIp,
	withRequestId,
} from "@meetploy/shared";

interface Env {
	core: Fetcher;
	/**
	 * Header the edge sets to the client address it observed (normally
	 * `X-Ploy-Client-IP`). Unset keeps whatever client IP headers the proxy sent.
	 */
	PLOY_CLIENT_IP_HEADER?: string;
}

interface Fetcher {
	fetch: (request: Request) => Promise<Response>;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const headers = new Headers(request.headers);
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

		return await env.core.fetch(
			withRequestId(new Request(request, { headers })),
		);
	},
};
