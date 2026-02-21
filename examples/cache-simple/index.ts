import type { Ploy } from "@meetploy/types";

export default {
	async fetch(request, env) {
		const url = new URL(request.url);

		// Set a cache entry: POST /set { key, value, ttl }
		if (url.pathname === "/set" && request.method === "POST") {
			const body = await request.json();
			const { key, value, ttl } = body as {
				key: string;
				value: string;
				ttl: number;
			};

			await env.CACHE.set(key, value, { ttl });

			return new Response(JSON.stringify({ success: true }), {
				headers: { "Content-Type": "application/json" },
			});
		}

		// Get a cache entry: GET /get?key=...
		if (url.pathname === "/get") {
			const key = url.searchParams.get("key");
			if (!key) {
				return new Response(
					JSON.stringify({ error: "Missing key parameter" }),
					{ status: 400, headers: { "Content-Type": "application/json" } },
				);
			}

			const value = await env.CACHE.get(key);

			return new Response(JSON.stringify({ key, value }), {
				headers: { "Content-Type": "application/json" },
			});
		}

		// Delete a cache entry: POST /delete { key }
		if (url.pathname === "/delete" && request.method === "POST") {
			const body = await request.json();
			const { key } = body as { key: string };

			await env.CACHE.delete(key);

			return new Response(JSON.stringify({ success: true }), {
				headers: { "Content-Type": "application/json" },
			});
		}

		return new Response(
			"Cache Test Worker - Available endpoints: /set, /get, /delete",
			{ headers: { "Content-Type": "text/plain" } },
		);
	},
} satisfies Ploy<PloyEnv>;
