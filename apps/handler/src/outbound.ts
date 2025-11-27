/**
 * Outbound worker that intercepts fetch requests from user workers.
 * Routes http://ai/* requests to the AI service, all others to the internet.
 *
 * User code should call fetch("http://ai/v1/chat/completions", ...) to use the AI service.
 * The X-Ploy-Project-Id and X-Ploy-Deployment-Id headers should be included for billing tracking.
 * These are available in the user worker's env as PLOY_PROJECT_ID and PLOY_DEPLOYMENT_ID.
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
			return env.ai.fetch(request);
		}

		// All other requests go to the internet
		return env.internet.fetch(request);
	},
};
