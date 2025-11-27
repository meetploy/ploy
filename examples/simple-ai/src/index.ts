interface Env {
	AI: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		// Health check endpoint
		if (url.pathname === "/health") {
			return new Response("ok");
		}

		// AI test endpoint - uses env.AI binding for LLM requests
		// Project/deployment context is automatically injected by the platform
		if (url.pathname === "/ai") {
			try {
				const response = await env.AI.fetch("http://ai/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						model: "glm-4.5-flash",
						messages: [{ role: "user", content: "just reply 'OK'" }],
					}),
				});

				const data = await response.text();
				return new Response(data, {
					status: response.status,
					headers: { "Content-Type": "application/json" },
				});
			} catch (error) {
				return new Response(
					JSON.stringify({
						error: error instanceof Error ? error.message : String(error),
					}),
					{ status: 500, headers: { "Content-Type": "application/json" } },
				);
			}
		}

		return new Response("hi!");
	},
};
