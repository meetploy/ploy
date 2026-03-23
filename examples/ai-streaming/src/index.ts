export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const aiExampleUrl = new URL("/ai", url.origin);
		aiExampleUrl.searchParams.set(
			"prompt",
			"Write a short poem about server sent events",
		);
		aiExampleUrl.searchParams.set("model", "auto");

		if (url.pathname === "/health") {
			return new Response("ok");
		}

		if (url.pathname === "/ai") {
			try {
				const model = url.searchParams.get("model") ?? "auto";
				const prompt =
					url.searchParams.get("prompt") ??
					"just reply with one short sentence";

				const stream = await env.AI.run(model, {
					prompt,
					stream: true,
				});

				return new Response(stream, {
					status: 200,
					headers: {
						"Cache-Control": "no-cache",
						Connection: "keep-alive",
						"Content-Type": "text/event-stream; charset=utf-8",
					},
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

		return new Response(
			[
				"# ai-streaming",
				"",
				"This example returns a streaming response built from `env.AI.run()`.",
				"",
				"## Try it",
				"",
				`GET ${aiExampleUrl.toString()}`,
				"",
				"```bash",
				`curl -N \"${aiExampleUrl.toString()}\"`,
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
