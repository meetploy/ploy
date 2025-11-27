interface Env {
	internal: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname + url.search;

		const projectId = request.headers.get("X-Ploy-Project-Id");
		const deploymentId = request.headers.get("X-Ploy-Deployment-Id");

		if (!projectId) {
			return new Response(
				JSON.stringify({ error: "Missing X-Ploy-Project-Id header" }),
				{
					status: 400,
					headers: { "Content-Type": "application/json" },
				},
			);
		}

		const headers = new Headers(request.headers);
		headers.set("X-Ploy-Project-Id", projectId);
		if (deploymentId) {
			headers.set("X-Ploy-Deployment-Id", deploymentId);
		}

		return await env.internal.fetch(`http://internal/ai${path}`, {
			method: request.method,
			headers,
			body: request.body,
		});
	},
};
