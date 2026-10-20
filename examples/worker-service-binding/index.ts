export default {
	async fetch(request, env) {
		const url = new URL(request.url);

		// Reached through the service binding rather than over the public URL.
		if (url.pathname === "/inner") {
			return Response.json({ ok: true, path: url.pathname });
		}

		// Calls the bound deployment internally. A relative URL resolves
		// against the target, so no public hostname is involved.
		if (url.pathname === "/call") {
			const response = await env.SELF.fetch("/inner");
			return Response.json({
				status: response.status,
				body: await response.json(),
			});
		}

		// Forwards the incoming request object as-is.
		if (url.pathname === "/forward") {
			const response = await env.SELF.fetch(
				new Request(new URL("/inner", url), request),
			);
			return new Response(await response.text(), {
				status: response.status,
				headers: { "Content-Type": "application/json" },
			});
		}

		// Recurses through the binding until the platform breaks the chain.
		if (url.pathname === "/loop") {
			const response = await env.SELF.fetch("/loop");
			return new Response(await response.text(), { status: response.status });
		}

		return new Response("Not Found", { status: 404 });
	},
} satisfies Ploy;
