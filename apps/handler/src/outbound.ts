/**
 * Outbound worker that intercepts fetch requests from user workers.
 * Routes http://ai/* requests to the AI service, all others to the internet.
 *
 * User code should call fetch("http://ai/v1/chat/completions", ...) to use the AI service.
 */

interface Env {
	ai: {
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

		// All other requests go to the internet
		return await env.internet.fetch(request);
	},
};
