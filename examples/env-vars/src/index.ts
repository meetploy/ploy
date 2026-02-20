import type { Ploy } from "@meetploy/types";

export default {
	async fetch(request, env) {
		const url = new URL(request.url);

		if (url.pathname === "/vars") {
			return Response.json({
				APP_NAME: env.vars.APP_NAME,
				SECRET_KEY: env.vars.SECRET_KEY,
				API_URL: env.vars.API_URL,
			});
		}

		return new Response(`Env Vars Worker - APP_NAME: ${env.vars.APP_NAME}`, {
			headers: { "Content-Type": "text/plain" },
		});
	},
} satisfies Ploy<PloyEnv>;
