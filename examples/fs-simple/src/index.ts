import type { Ploy } from "@meetploy/types";

export default {
	async fetch(request, env) {
		const url = new URL(request.url);

		// Put a file: POST /put { key, value, contentType? }
		if (url.pathname === "/put" && request.method === "POST") {
			const body = await request.json();
			const { key, value, contentType } = body as {
				key: string;
				value: string;
				contentType?: string;
			};

			await env.FILES.put(key, value, { contentType });

			return new Response(JSON.stringify({ success: true }), {
				headers: { "Content-Type": "application/json" },
			});
		}

		// Get a file: GET /get?key=...
		if (url.pathname === "/get") {
			const key = url.searchParams.get("key");
			if (!key) {
				return new Response(
					JSON.stringify({ error: "Missing key parameter" }),
					{ status: 400, headers: { "Content-Type": "application/json" } },
				);
			}

			const file = await env.FILES.get(key);

			if (!file) {
				return new Response(JSON.stringify({ error: "Not found" }), {
					status: 404,
					headers: { "Content-Type": "application/json" },
				});
			}

			return new Response(file.body, {
				headers: { "Content-Type": file.contentType },
			});
		}

		// Delete a file: POST /delete { key }
		if (url.pathname === "/delete" && request.method === "POST") {
			const body = await request.json();
			const { key } = body as { key: string };

			await env.FILES.delete(key);

			return new Response(JSON.stringify({ success: true }), {
				headers: { "Content-Type": "application/json" },
			});
		}

		// List files: GET /list?prefix=...
		if (url.pathname === "/list") {
			const prefix = url.searchParams.get("prefix") || undefined;

			const result = await env.FILES.list({ prefix });

			return new Response(JSON.stringify(result), {
				headers: { "Content-Type": "application/json" },
			});
		}

		return new Response("FS Test Worker", {
			headers: { "Content-Type": "text/plain" },
		});
	},
} satisfies Ploy<PloyEnv>;
