/**
 * AI worker that forwards requests to the internal AI proxy service.
 *
 * Expects X-Ploy-Project-Id header for billing tracking.
 * User code should include this header when calling http://ai/*
 */

interface Env {
	internal: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname + url.search;

		// Forward to internal AI proxy service
		return await env.internal.fetch(`http://internal/ai${path}`, {
			method: request.method,
			headers: request.headers,
			body: request.body,
		});
	},
};
