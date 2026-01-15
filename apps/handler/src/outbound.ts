/**
 * Outbound worker that intercepts fetch requests from user workers.
 * Routes http://ai/*, http://d1/*, and http://broker/* requests to their respective services.
 * All other requests go to the internet.
 *
 * User code should call fetch("http://ai/v1/chat/completions", ...) to use the AI service.
 * User code should call fetch("http://d1/", ...) to use the D1 database service.
 * User code should call fetch("http://broker/", ...) to use the Broker service.
 */
import type { Ploy } from "@meetploy/types";

interface InternalEnv {
	ai: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
	d1: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
	broker: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
	internet: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);

		// Intercept requests to http://ai/* and route to the AI service
		if (url.hostname === "ai") {
			return await env.ai.fetch(request);
		}

		// Intercept requests to http://d1/* and route to the D1 service
		if (url.hostname === "d1") {
			return await env.d1.fetch(request);
		}

		// Intercept requests to http://broker/* and route to the Broker service
		if (url.hostname === "broker") {
			return await env.broker.fetch(request);
		}

		// All other requests go to the internet
		return await env.internet.fetch(request);
	},
} satisfies Ploy<InternalEnv>;
