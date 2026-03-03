export default {
	async fetch(request, env) {
		const url = new URL(request.url);

		// Health check endpoint
		if (url.pathname === "/health") {
			return new Response("ok");
		}

		// AI test endpoint - uses env.PLOY_AI_URL and env.PLOY_AI_TOKEN
		if (url.pathname === "/ai") {
			try {
				// Get model and prompt from query parameters
				const model = url.searchParams.get("model") || "auto";
				const prompt = url.searchParams.get("prompt") || "just reply 'OK'";

				const response = await fetch(`${env.PLOY_AI_URL}/chat/completions`, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${env.PLOY_AI_TOKEN}`,
					},
					body: JSON.stringify({
						model: model,
						messages: [{ role: "user", content: prompt }],
					}),
				});

				const data = await response.json();
				return new Response(JSON.stringify(data), {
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
} satisfies Ploy;
