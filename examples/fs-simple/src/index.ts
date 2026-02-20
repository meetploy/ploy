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
			const prefix = url.searchParams.get("prefix") ?? undefined;

			const result = await env.FILES.list({ prefix });

			return new Response(JSON.stringify(result), {
				headers: { "Content-Type": "application/json" },
			});
		}

		const usage = `# FS Storage Worker

## PUT a file

  curl -X POST http://localhost:3000/put \\
    -H "Content-Type: application/json" \\
    -d '{"key": "hello.txt", "value": "Hello, world!", "contentType": "text/plain"}'

  curl -X POST http://localhost:3000/put \\
    -H "Content-Type: application/json" \\
    -d '{"key": "page.html", "value": "<html><body><h1>Hello</h1></body></html>", "contentType": "text/html"}'

  curl -X POST http://localhost:3000/put \\
    -H "Content-Type: application/json" \\
    -d '{"key": "data.json", "value": "{\\"name\\": \\"ploy\\", \\"version\\": 1}", "contentType": "application/json"}'

  curl -X POST http://localhost:3000/put \\
    -H "Content-Type: application/json" \\
    -d '{"key": "image.png", "value": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==", "contentType": "image/png"}'

## GET a file

  curl http://localhost:3000/get?key=hello.txt
  curl http://localhost:3000/get?key=page.html
  curl http://localhost:3000/get?key=data.json
  curl http://localhost:3000/get?key=image.png -o downloaded.png

## LIST all files

  curl http://localhost:3000/list
  curl http://localhost:3000/list?prefix=docs/

## DELETE a file

  curl -X POST http://localhost:3000/delete \\
    -H "Content-Type: application/json" \\
    -d '{"key": "hello.txt"}'
`;

		return new Response(usage, {
			headers: { "Content-Type": "text/plain; charset=utf-8" },
		});
	},
} satisfies Ploy<PloyEnv>;
