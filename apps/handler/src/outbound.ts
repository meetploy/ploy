/**
 * Outbound worker that intercepts fetch requests from user workers.
 * User workers receive platform resources through scoped service-binding
 * facades. Global fetch is internet-only and reserved service hostnames are
 * rejected explicitly.
 */
import { APPLE_PUSH_PATH_HEADER, APPLE_PUSH_ROUTES } from "@meetploy/shared";

import type { Ploy } from "@meetploy/types";

interface InternalEnv {
	internet: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
	ai: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
	internal: {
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

		const applePushRoute = APPLE_PUSH_ROUTES.get(url.origin);
		if (applePushRoute) {
			const headers = new Headers(request.headers);
			headers.set(APPLE_PUSH_PATH_HEADER, url.pathname + url.search);
			if (!headers.has("user-agent")) {
				headers.set("user-agent", "ploy");
			}
			try {
				return await env.internal.fetch(`http://internal${applePushRoute}`, {
					method: request.method,
					headers,
					body: request.body,
					redirect: "manual",
				});
			} catch {
				return Response.json(
					{ error: "PloyPushConnectionFailed" },
					{ status: 502 },
				);
			}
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
