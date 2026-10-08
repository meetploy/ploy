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
		for (const name of Array.from(headers.keys())) {
			if (name.toLowerCase().startsWith("x-ploy-")) {
				headers.delete(name);
			}
		}
		return await env.core.fetch(new Request(request, { headers }));
	},
};
