interface Env {
	AI_URL: string;
	AI_TOKEN: string;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		// Health check endpoint
		if (url.pathname === "/health") {
			return new Response("ok");
		}

		// AI test endpoint - uses env.AI_URL and env.AI_TOKEN
		if (url.pathname === "/ai") {
			try {
				const response = await fetch(env.AI_URL, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${env.AI_TOKEN}`,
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
