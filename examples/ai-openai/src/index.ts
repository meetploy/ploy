import OpenAI from "openai";

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const aiExampleUrl = new URL("/ai", url.origin);
		aiExampleUrl.searchParams.set(
			"prompt",
			"Write a haiku about direct API calls",
		);
		aiExampleUrl.searchParams.set("model", "auto");

		if (url.pathname === "/health") {
			return new Response("ok");
		}

		if (url.pathname === "/ai") {
			try {
				const model = url.searchParams.get("model") ?? "auto";
				const prompt = url.searchParams.get("prompt") ?? "just reply 'OK'";
				const client = new OpenAI({
					apiKey: env.PLOY_AI_TOKEN,
					baseURL: env.PLOY_AI_URL,
				});

				const response = await client.chat.completions.create({
					model,
					messages: [{ role: "user", content: prompt }],
				});

				return new Response(JSON.stringify(response), {
					status: 200,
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

		return new Response(
			[
				"# ai-openai",
				"",
				"This example uses the OpenAI SDK with `PLOY_AI_URL` and `PLOY_AI_TOKEN`.",
				"",
				"## Try it",
				"",
				`GET ${aiExampleUrl.toString()}`,
				"",
				"```bash",
				`curl \"${aiExampleUrl.toString()}\"`,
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
