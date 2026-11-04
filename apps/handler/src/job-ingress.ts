import { workerInvocationKind } from "@meetploy/shared";

import internalIngress from "./internal-ingress.js";

interface Fetcher {
	fetch: (request: Request) => Promise<Response>;
}

interface Env {
	core: Fetcher;
	jobs?: Fetcher;
	HANDLER_JOB_ISOLATION?: string;
}

async function dispatch(request: Request, env: Env): Promise<Response> {
	// This module is bound only to the private ingress socket, never public ingress.
	const kind = workerInvocationKind((name) =>
		name === "X-Ploy-Trusted-Internal" ? "true" : request.headers.get(name),
	);
	if (env.HANDLER_JOB_ISOLATION !== "true" || kind === "request") {
		return await internalIngress.fetch(request, env);
	}
	if (!env.jobs) {
		return new Response("Background handler unavailable", { status: 503 });
	}
	// Never fall back to HTTP: a failed response may already have executed a job.
	return await internalIngress.fetch(request, { core: env.jobs });
}

export default { fetch: dispatch };
