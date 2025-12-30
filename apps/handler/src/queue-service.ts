/**
 * Queue service worker that forwards queue/workflow requests to the queue service.
 * Routes http://queue/* requests to the actual queue service.
 */

interface Env {
	internet: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
	QUEUE_SERVICE_URL?: string;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const queueServiceUrl = env.QUEUE_SERVICE_URL || "http://localhost:4005";

		const url = new URL(request.url);
		// Rewrite URL to point to actual queue service
		const targetUrl = `${queueServiceUrl}${url.pathname}${url.search}`;

		// Forward the request
		const response = await env.internet.fetch(targetUrl, {
			method: request.method,
			headers: request.headers,
			body: request.body,
		});

		return response;
	},
};
