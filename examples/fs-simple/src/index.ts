interface SignRequest {
	key: string;
	method?: "GET" | "PUT";
	contentType?: string;
	maxSize?: number;
	contentDisposition?: "attachment" | "inline";
	expiresIn?: number;
}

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

		// Stream a file in or out: PUT/GET/HEAD /files/<key>
		if (url.pathname.startsWith("/files/")) {
			const key = decodeURIComponent(url.pathname.slice("/files/".length));

			if (request.method === "PUT") {
				const length = request.headers.get("Content-Length");
				const object = await env.FILES.put(key, request.body, {
					contentType:
						request.headers.get("Content-Type") ?? "application/octet-stream",
					size: length === null ? undefined : Number(length),
				});
				return Response.json(object);
			}

			if (request.method === "HEAD") {
				const object = await env.FILES.head(key);
				return new Response(null, {
					status: object ? 200 : 404,
					headers: object
						? {
								"Content-Type": object.contentType ?? "",
								"X-File-Size": String(object.size),
								ETag: object.httpEtag,
							}
						: {},
				});
			}

			const range = request.headers.get("Range")?.match(/^bytes=(\d+)-(\d+)$/);
			const object = await env.FILES.get(
				key,
				range
					? {
							range: {
								offset: Number(range[1]),
								length: Number(range[2]) - Number(range[1]) + 1,
							},
						}
					: {},
			);
			if (!object) {
				return new Response("Not found", { status: 404 });
			}
			const headers = new Headers({ ETag: object.httpEtag });
			object.writeHttpMetadata(headers);
			return new Response(object.body, {
				status: object.range ? 206 : 200,
				headers,
			});
		}

		// Create a signed URL: POST /sign { key, method?, contentType?, maxSize?, contentDisposition? }
		if (url.pathname === "/sign" && request.method === "POST") {
			const body: SignRequest = await request.json();
			const { key, ...options } = body;
			return Response.json(await env.FILES.createSignedUrl(key, options));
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
			const cursor = url.searchParams.get("cursor") ?? undefined;
			const limit = url.searchParams.get("limit");

			const result = await env.FILES.list({
				prefix,
				cursor,
				limit: limit ? Number(limit) : undefined,
			});

			return new Response(JSON.stringify(result), {
				headers: { "Content-Type": "application/json" },
			});
		}

		const usage = `# FS Storage Worker

## PUT a file

  curl -X POST http://localhost:8787/put \\
    -H "Content-Type: application/json" \\
    -d '{"key": "hello.txt", "value": "Hello, world!", "contentType": "text/plain"}'

  curl -X POST http://localhost:8787/put \\
    -H "Content-Type: application/json" \\
    -d '{"key": "page.html", "value": "<html><body><h1>Hello</h1></body></html>", "contentType": "text/html"}'

  curl -X POST http://localhost:8787/put \\
    -H "Content-Type: application/json" \\
    -d '{"key": "data.json", "value": "{\\"name\\": \\"ploy\\", \\"version\\": 1}", "contentType": "application/json"}'

  curl -X POST http://localhost:8787/put \\
    -H "Content-Type: application/json" \\
    -d '{"key": "image.png", "value": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==", "contentType": "image/png"}'

## GET a file

  curl http://localhost:8787/get?key=hello.txt
  curl http://localhost:8787/get?key=page.html
  curl http://localhost:8787/get?key=data.json
  curl http://localhost:8787/get?key=image.png -o downloaded.png

## LIST all files

  curl http://localhost:8787/list
  curl http://localhost:8787/list?prefix=docs/

## DELETE a file

  curl -X POST http://localhost:8787/delete \\
    -H "Content-Type: application/json" \\
    -d '{"key": "hello.txt"}'
`;

		return new Response(usage, {
			headers: { "Content-Type": "text/plain; charset=utf-8" },
		});
	},
} satisfies Ploy;
