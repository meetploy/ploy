import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

import { parseExecutionJson } from "./execution-authority.js";
import { executionRegistrationRequestSchema } from "./execution-registration.js";

import type { ExecutionRegistrationRequest } from "./execution-registration.js";

/** Fixed relay only; internal handler MUST independently authenticate CURRENT enrolled Ed issuer. */
export function createExecutionRegistrationGateway(
	relay: (
		path: "initial" | "initial-metadata",
		request: ExecutionRegistrationRequest,
	) => Promise<Response>,
): Hono {
	const routes = new Hono();
	routes.use(
		"*",
		bodyLimit({
			maxSize: 65536,
			onError: (context) =>
				context.json({ code: "EXECUTION_REGISTRATION_INVALID" }, 413),
		}),
	);
	for (const [path, action] of [
		["initial", "register-initial"],
		["initial-metadata", "initial-metadata"],
	] as const) {
		routes.post(`/:issuerId/${path}`, async (context) => {
			context.header("Cache-Control", "no-store");
			let relayed: Response;
			try {
				const request = executionRegistrationRequestSchema.parse(
					parseExecutionJson(await context.req.text()),
				);
				if (
					request.issuerId !== context.req.param("issuerId") ||
					request.action !== action
				) {
					return context.json({ code: "EXECUTION_REGISTRATION_INVALID" }, 401);
				}
				relayed = await relay(path, request);
			} catch {
				return context.json({ code: "EXECUTION_REGISTRATION_INVALID" }, 401);
			}
			// fetch() responses carry immutable headers, and Hono merges context
			// headers into whatever the handler returns, so re-wrap the relay reply.
			return new Response(relayed.body, {
				status: relayed.status,
				headers: {
					"Content-Type":
						relayed.headers.get("content-type") ?? "application/json",
					"Cache-Control": "no-store",
				},
			});
		});
	}
	return routes;
}
