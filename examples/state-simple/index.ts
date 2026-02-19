import type { Ploy } from "@meetploy/types";

export default {
	async fetch(request, env) {
		const url = new URL(request.url);

		// Set a state entry: POST /set { key, value }
		if (url.pathname === "/set" && request.method === "POST") {
			const body = await request.json();
			const { key, value } = body as {
				key: string;
				value: string;
			};

			await env.STATE.set(key, value);

			return new Response(JSON.stringify({ success: true }), {
				headers: { "Content-Type": "application/json" },
			});
		}

		// Get a state entry: GET /get?key=...
		if (url.pathname === "/get") {
			const key = url.searchParams.get("key");
			if (!key) {
				return new Response(
					JSON.stringify({ error: "Missing key parameter" }),
					{ status: 400, headers: { "Content-Type": "application/json" } },
				);
			}

			const value = await env.STATE.get(key);

			return new Response(JSON.stringify({ key, value }), {
				headers: { "Content-Type": "application/json" },
			});
		}

		// Delete a state entry: POST /delete { key }
		if (url.pathname === "/delete" && request.method === "POST") {
			const body = await request.json();
			const { key } = body as { key: string };

			await env.STATE.delete(key);

			return new Response(JSON.stringify({ success: true }), {
				headers: { "Content-Type": "application/json" },
			});
		}

		return new Response(
			"State Test Worker - Available endpoints: /set, /get, /delete",
			{ headers: { "Content-Type": "text/plain" } },
		);
	},
} satisfies Ploy<PloyEnv>;
