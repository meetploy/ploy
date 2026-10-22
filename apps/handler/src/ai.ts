/**
 * AI worker that forwards requests to the internal AI proxy service.
 *
 * Expects the scoped AI facade to provide the billing headers.
 */
import type { Ploy } from "@meetploy/types";

interface InternalEnv {
	internal: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const path = url.pathname + url.search;

		// Forward to internal AI proxy service
		return await env.internal.fetch(`http://internal/ai${path}`, {
			method: request.method,
			headers: request.headers,
			body: request.body,
		});
	},
} satisfies Ploy<InternalEnv>;
