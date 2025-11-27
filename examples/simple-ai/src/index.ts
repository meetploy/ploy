interface Env {
	__PLOY_PROJECT_ID?: string;
	__PLOY_DEPLOYMENT_ID?: string;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		// Health check endpoint
		if (url.pathname === "/health") {
			return new Response("ok");
		}

		// AI test endpoint - uses fetch("http://ai/...") for LLM requests
		// Project context headers must be included for billing
		if (url.pathname === "/ai") {
			try {
				const headers: Record<string, string> = {
					"Content-Type": "application/json",
				};
				if (env.__PLOY_PROJECT_ID) {
					headers["X-Ploy-Project-Id"] = env.__PLOY_PROJECT_ID;
				}
				if (env.__PLOY_DEPLOYMENT_ID) {
					headers["X-Ploy-Deployment-Id"] = env.__PLOY_DEPLOYMENT_ID;
				}

				const response = await fetch("http://ai/v1/chat/completions", {
					method: "POST",
					headers,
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
