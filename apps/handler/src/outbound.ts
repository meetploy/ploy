/**
 * Outbound worker that intercepts fetch requests from user workers.
 * Routes http://ai/*, http://d1/*, and http://queue/* requests to their respective services.
 * All other requests go to the internet.
 *
 * User code should call fetch("http://ai/v1/chat/completions", ...) to use the AI service.
 * User code should call fetch("http://d1/", ...) to use the D1 database service.
 * User code should call fetch("http://queue/", ...) to use the Queue service.
 */

interface Env {
	ai: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
	d1: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
	queue: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
	internet: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		// Intercept requests to http://ai/* and route to the AI service
		if (url.hostname === "ai") {
			return await env.ai.fetch(request);
		}

		// Intercept requests to http://d1/* and route to the D1 service
		if (url.hostname === "d1") {
			return await env.d1.fetch(request);
		}

		// Intercept requests to http://queue/* and route to the Queue service
		if (url.hostname === "queue") {
			return await env.queue.fetch(request);
		}

		// All other requests go to the internet
		return await env.internet.fetch(request);
	},
};
