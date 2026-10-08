import { healthResponse } from "./health.js";

interface Env {
	core: Fetcher;
}

interface Fetcher {
	fetch: (request: Request) => Promise<Response>;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const health = healthResponse(request);
		if (health) {
			return health;
		}

		const headers = new Headers(request.headers);
		headers.set("X-Ploy-Trusted-Internal", "true");
		return await env.core.fetch(new Request(request, { headers }));
	},
};
