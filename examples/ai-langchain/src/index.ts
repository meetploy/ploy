import { ChatOpenAI } from "@langchain/openai";
import { createAgent, tool } from "langchain";
import * as z from "zod";

import type { Ploy } from "@meetploy/types";

import type { Env } from "./env.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const getWeather = (tool as any)(
	(input: { city: string }) => `It's always sunny in ${input.city}!`,
	{
		name: "get_weather",
		description: "Get the weather for a given city",
		schema: z.object({
			city: z.string().describe("The city to get the weather for"),
		}),
	},
);

export default {
	async fetch(request, env) {
		const url = new URL(request.url);

		if (url.pathname === "/health") {
			return new Response("ok");
		}

		if (url.pathname === "/ai") {
			try {
				const prompt = url.searchParams.get("prompt") || "just reply 'OK'";

				const model = new ChatOpenAI({
					model: "glm-4.6v-flash",
					apiKey: env.AI_TOKEN,
					configuration: {
						baseURL: env.AI_URL,
					},
				});

				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				const agent = (createAgent as any)({
					model,
					tools: [getWeather],
				});

				const result = await agent.invoke({
					messages: [{ role: "user", content: prompt }],
				});

				const lastMessage = result.messages[result.messages.length - 1];
				const content =
					typeof lastMessage.content === "string"
						? lastMessage.content
						: JSON.stringify(lastMessage.content);

				return new Response(
					JSON.stringify({
						choices: [
							{
								message: {
									role: "assistant",
									content: content,
								},
							},
						],
					}),
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				);
			} catch (error) {
				return new Response(
					JSON.stringify({
						error: error instanceof Error ? error.message : String(error),
					}),
					{ status: 500, headers: { "Content-Type": "application/json" } },
				);
			}
		}

		return new Response("LangChain agent example!");
	},
} satisfies Ploy<Env>;
