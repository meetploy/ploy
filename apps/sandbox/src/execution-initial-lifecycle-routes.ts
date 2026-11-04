import { createHash, timingSafeEqual } from "node:crypto";

import { Hono } from "hono";

import { createPrivateExecutionInitialLifecycleService } from "./execution-initial-lifecycle-service.js";

/** Private transport adapter only; enrolled Source/ledger authority remains inside Host. */
export function createPrivateExecutionInitialRoutes() {
	if (arguments.length !== 0) {
		throw Error("EXECUTION_INITIAL_UNAVAILABLE");
	}
	let host:
		| ReturnType<typeof createPrivateExecutionInitialLifecycleService>
		| undefined;
	const routes = new Hono();
	routes.use("*", async (context, next) => {
		context.header("Cache-Control", "no-store");
		await next();
	});
	routes.post("/initial", async (context) => {
		try {
			const token = process.env.SANDBOX_AUTH_TOKEN?.trim();
			const header = context.req.header("Authorization");
			if (
				!token ||
				!header ||
				!timingSafeEqual(
					createHash("sha256").update(`Bearer ${token}`).digest(),
					createHash("sha256").update(header).digest(),
				)
			) {
				return context.json(
					{ code: "EXECUTION_INITIAL_TRANSPORT_AUTH_REQUIRED" },
					401,
				);
			}
			const raw = context.req.raw,
				url = new URL(raw.url);
			if (
				url.pathname !== "/v1/sandboxes/_private_execution/initial" ||
				url.search ||
				url.hash
			) {
				return context.json({ code: "EXECUTION_INITIAL_UNAVAILABLE" }, 404);
			}
			if (raw.signal.aborted) {
				return context.json({ code: "EXECUTION_INITIAL_UNAVAILABLE" }, 503);
			}
			// Construct lazily only after transport authentication, and retain the RAM owner across requests.
			host ??= createPrivateExecutionInitialLifecycleService();
			const headers = new Headers();
			const contentType = raw.headers.get("Content-Type");
			if (contentType) {
				headers.set("Content-Type", contentType);
			}
			const init: RequestInit & { duplex: "half" } = {
				method: raw.method,
				headers,
				body: raw.body,
				signal: raw.signal,
				duplex: "half",
			};
			// A fixed server-owned normalization, not a caller-selected URL or a new deadline.
			const normalized = new Request(
				"https://initial-host.invalid/execution-backends/initial",
				init,
			);
			const response = await host.handle(normalized);
			return new Response(response.body, {
				status: response.status,
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store",
				},
			});
		} catch {
			return context.json({ code: "EXECUTION_INITIAL_UNAVAILABLE" }, 503);
		}
	});
	return routes;
}
