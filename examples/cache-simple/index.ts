export default {
	async fetch(request, env) {
		const url = new URL(request.url);

		// Set a cache entry: POST /set { key, value, ttl? }
		if (url.pathname === "/set" && request.method === "POST") {
			const body = await request.json();
			const { key, value, ttl } = body as {
				key: string;
				value: string;
				ttl?: number;
			};

			await env.CACHE.set(key, value, ttl ? { ttl } : undefined);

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

		const readme = `# Cache Example

A Redis-backed cache binding with optional TTL. Copy and paste:

## Set a value

\`\`\`sh
curl -X POST ${url.origin}/set \\
  -H 'content-type: application/json' \\
  -d '{"key":"greeting","value":"hello"}'
\`\`\`

## Set a value that expires after 60s

\`\`\`sh
curl -X POST ${url.origin}/set \\
  -H 'content-type: application/json' \\
  -d '{"key":"session","value":"abc","ttl":60}'
\`\`\`

## Get a value

\`\`\`sh
curl ${url.origin}/get?key=greeting
\`\`\`
`;

		return new Response(readme, {
			headers: { "Content-Type": "text/markdown; charset=utf-8" },
		});
	},
} satisfies Ploy;
