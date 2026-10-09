import { withRequestId } from "@meetploy/shared";

interface Env {
	core: Fetcher;
}

interface Fetcher {
	fetch: (request: Request) => Promise<Response>;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const headers = new Headers(request.headers);
		headers.set("X-Ploy-Trusted-Internal", "true");
		return await env.core.fetch(
			withRequestId(new Request(request, { headers })),
		);
	},
};
