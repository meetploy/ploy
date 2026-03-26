export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const aiExampleUrl = new URL("/ai", url.origin);
		aiExampleUrl.searchParams.set("prompt", "Write a haiku about local dev");
		aiExampleUrl.searchParams.set("model", "auto");

		// Health check endpoint
		if (url.pathname === "/health") {
			return new Response("ok");
		}

		// AI test endpoint - uses env.AI.run()
		if (url.pathname === "/ai") {
			try {
				// Get model and prompt from query parameters
				const model = url.searchParams.get("model") ?? "auto";
				const prompt = url.searchParams.get("prompt") ?? "just reply 'OK'";

				const response = await env.AI.run(model, {
					prompt,
				});

				return new Response(JSON.stringify(response), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			} catch (error) {
				const payload =
					error instanceof Error &&
					"payload" in error &&
					typeof error.payload === "object" &&
					error.payload !== null
						? error.payload
						: {
								error: error instanceof Error ? error.message : String(error),
							};
				const status =
					error instanceof Error &&
					"status" in error &&
					typeof error.status === "number"
						? error.status
						: payload &&
							  typeof payload === "object" &&
							  "error" in payload &&
							  payload.error === "Pro plan required"
							? 403
							: 500;
				const responsePayload =
					status === 403 &&
					payload &&
					typeof payload === "object" &&
					"error" in payload &&
					payload.error === "Pro plan required"
						? {
								error: "Pro plan required",
								message:
									"AI service requires a Pro plan. Please upgrade to use this feature.",
							}
						: payload;

				return new Response(JSON.stringify(responsePayload), {
					status,
					headers: { "Content-Type": "application/json" },
				});
			}
		}

		return new Response(
			[
				"# ai-simple",
				"",
				"This example runs a prompt through `env.AI.run()`.",
				"",
				"## Try it",
				"",
				`GET ${aiExampleUrl.toString()}`,
				"",
				"```bash",
				`curl "${aiExampleUrl.toString()}"`,
				"```",
				"",
				"## Endpoints",
				"",
				`- \`GET ${new URL("/health", url.origin).toString()}\``,
				`- \`GET ${new URL("/ai", url.origin).toString()}?prompt=...&model=auto\``,
			].join("\n"),
			{
				headers: {
					"Content-Type": "text/markdown; charset=utf-8",
				},
			},
		);
	},
} satisfies Ploy;
