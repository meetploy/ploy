/**
 * Outbound worker that intercepts fetch requests from user workers.
 * User workers receive platform resources through scoped service-binding
 * facades. Global fetch is internet-only and reserved service hostnames are
 * rejected explicitly.
 */
import type { Ploy } from "@meetploy/types";

interface InternalEnv {
	internet: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
	ai: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (url.hostname === "ai") {
			return await env.ai.fetch(request);
		}
		if (["db", "broker", "sandbox", "internal", "s3"].includes(url.hostname)) {
			return new Response(
				"Platform service hostnames are not available to user fetch",
				{
					status: 403,
				},
			);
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
