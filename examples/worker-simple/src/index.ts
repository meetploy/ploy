import { id } from "@steebchen/id";

export default {
	async fetch(request, _env, ctx) {
		const url = new URL(request.url);

		if (url.pathname === "/echo-url") {
			return Response.json({
				url: request.url,
				forwardedProto: request.headers.get("x-forwarded-proto"),
				method: request.method,
				body:
					request.method === "GET" || request.method === "HEAD"
						? null
						: await request.text(),
			});
		}

		if (url.pathname === "/wait-until") {
			const callbackUrl = url.searchParams.get("url");
			if (!callbackUrl) {
				return new Response("Missing url query parameter", { status: 400 });
			}

			const requestedDelayMs = Number.parseInt(
				url.searchParams.get("delayMs") ?? "250",
				10,
			);
			const delayMs =
				Number.isFinite(requestedDelayMs) && requestedDelayMs >= 0
					? requestedDelayMs
					: 250;

			ctx.waitUntil(
				(async () => {
					await new Promise((resolve) => setTimeout(resolve, delayMs));
					await fetch(callbackUrl, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							delayMs,
							source: "worker-simple",
						}),
					});
					// eslint-disable-next-line no-console
					console.log("PLOY_WAIT_UNTIL_TEST: completed");
				})(),
			);

			return Response.json({
				delayMs,
				scheduled: true,
			});
		}

		// eslint-disable-next-line no-console
		console.log("PLOY_CONSOLE_TEST: handling request");
		return Response.json({
			message: "hello world",
			id: id(),
		});
	},
} satisfies Ploy;
