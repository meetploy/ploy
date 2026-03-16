export default {
	async fetch(request: Request, env: PloyEnv) {
		const url = new URL(request.url);

		if (url.pathname === "/init") {
			const exec = await env.DB.exec(`
				CREATE TABLE IF NOT EXISTS users (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					email TEXT UNIQUE NOT NULL,
					name TEXT NOT NULL
				);
			`);

			await env.DB.prepare(
				"INSERT OR REPLACE INTO users (email, name) VALUES (?, ?)",
			)
				.bind("ada@example.com", "Ada Lovelace")
				.run();

			await env.KV.put("app:settings", JSON.stringify({ theme: "edge" }), {
				metadata: { version: 1 },
			});
			await env.KV.put(
				"blob:greeting",
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("hello from kv"));
						controller.close();
					},
				}),
			);

			return Response.json({ ok: true, exec });
		}

		if (url.pathname === "/user/ada") {
			const user = await env.DB.prepare(
				"SELECT email, name FROM users WHERE email = ?",
			)
				.bind("ada@example.com")
				.first<{ email: string; name: string }>();

			return Response.json({ user });
		}

		if (url.pathname === "/settings") {
			const settings = await env.KV.getWithMetadata<{ theme: string }>(
				"app:settings",
				{
					type: "json",
					cacheTtl: 30,
				},
			);
			return Response.json(settings);
		}

		if (url.pathname === "/settings-bulk") {
			const values = await env.KV.get<{ theme: string }>(
				["app:settings", "missing:key"],
				{
					type: "json",
					cacheTtl: 30,
				},
			);

			return Response.json({
				settings: values.get("app:settings") ?? null,
				missing: values.get("missing:key") ?? null,
			});
		}

		if (url.pathname === "/blob") {
			const stream = await env.KV.get("blob:greeting", "stream");
			const text = stream ? await new Response(stream).text() : null;
			return Response.json({ text });
		}

		if (url.pathname === "/list") {
			const listed = await env.KV.list({ prefix: "app:" });
			return Response.json(listed);
		}

		return new Response(
			"Cloudflare compatibility example: /init, /user/ada, /settings, /settings-bulk, /blob, /list",
			{
				headers: { "Content-Type": "text/plain" },
			},
		);
	},
} satisfies {
	fetch: (
		request: Request,
		env: PloyEnv,
	) => Response | Promise<Response>;
};
