/**
 * Outbound worker that intercepts fetch requests from user workers.
 * Routes http://ai/*, http://db/*, http://broker/*, http://sandbox/*, and http://internal/* requests to their respective services.
 * All other requests go to the internet.
 *
 * User code should call fetch("http://ai/v1/chat/completions", ...) to use the AI service.
 * User code should call fetch("http://db/", ...) to use the DB database service.
 * User code should call fetch("http://broker/", ...) to use the Broker service.
 * User code should call fetch("http://internal/", ...) to use the Internal service.
 */
import type { Ploy } from "@meetploy/types";

interface InternalEnv {
	ai: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
	db: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
	broker: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
	sandbox: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
	internal: {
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

		// Intercept requests to http://db/* and route to the DB service
		if (url.hostname === "db") {
			return await env.db.fetch(request);
		}

		// Intercept requests to http://broker/* and route to the Broker service
		if (url.hostname === "broker") {
			return await env.broker.fetch(request);
		}

		// Intercept requests to http://sandbox/* and route to the Sandbox service
		if (url.hostname === "sandbox") {
			return await env.sandbox.fetch(request);
		}

		// Intercept requests to http://internal/* and route to the Internal service
		if (url.hostname === "internal") {
			return await env.internal.fetch(request);
		}

		// All other requests go to the internet
		if (request.headers.has("user-agent")) {
			return await env.internet.fetch(request);
		}

		const headers = new Headers(request.headers);
		headers.set("user-agent", "ploy");

		return await env.internet.fetch(new Request(request, { headers }));
	},
} satisfies Ploy<InternalEnv>;
