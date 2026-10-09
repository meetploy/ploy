interface Env {
	core: Fetcher;
}

interface Fetcher {
	fetch: (request: Request) => Promise<Response>;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const headers = new Headers(request.headers);
		for (const name of Array.from(headers.keys())) {
			if (name.toLowerCase().startsWith("x-ploy-")) {
				headers.delete(name);
			}
		}
		const response = await env.core.fetch(new Request(request, { headers }));
		const result = new Response(response.body, response);
		if (!result.headers.has("X-Ploy-Response-Source")) {
			result.headers.set("X-Ploy-Response-Source", "platform");
		}
		return result;
	},
};
