import { id } from "@steebchen/id";

import { handleErrorRoute } from "./errors.js";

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

		if (url.pathname.startsWith("/errors/")) {
			const errorResponse = handleErrorRoute(url.pathname, ctx);
			if (errorResponse) {
				return await errorResponse;
			}
		}

		if (url.pathname === "/burn-cpu") {
			// Bounded busy work that outlasts any sub-second CPU limit. Date.now()
			// does not advance inside synchronous code, so count iterations instead.
			let state = 0x9e3779b9;
			for (let i = 0; i < 400_000_000; i++) {
				state ^= state << 13;
				state ^= state >>> 17;
				state ^= state << 5;
			}
			return Response.json({ state, burned: true });
		}

		if (url.pathname === "/grow-memory") {
			// Keeps up to 4 GiB, in one go or with breaks for other requests.
			const slowly = url.searchParams.has("slowly");
			const kept: unknown[] = [await request.text()];
			for (let i = 0; i < 4096; i++) {
				kept.push(new Array(131_072).fill(i + 0.5));
				if (slowly) {
					await new Promise((resolve) => setTimeout(resolve, 1));
				}
			}
			return Response.json({ kept: kept.length });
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
