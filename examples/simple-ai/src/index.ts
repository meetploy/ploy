interface Env {
	PLOY_PROJECT_ID: string;
	PLOY_DEPLOYMENT_ID: string;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		// Health check endpoint
		if (url.pathname === "/health") {
			return new Response("ok");
		}

		// AI test endpoint
		if (url.pathname === "/ai") {
			try {
				const response = await fetch("http://ai/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Ploy-Project-Id": env.PLOY_PROJECT_ID || "",
						"X-Ploy-Deployment-Id": env.PLOY_DEPLOYMENT_ID || "",
					},
					body: JSON.stringify({
						model: "gpt-4o-mini",
						messages: [{ role: "user", content: "Say hello in one word" }],
						max_tokens: 10,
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
