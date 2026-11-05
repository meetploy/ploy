import { createMiddleware } from "hono/factory";

import { recordPlatformHttpRequest } from "./platform-metrics.js";

const probePaths = new Set([
	"/",
	"/livez",
	"/readyz",
	"/health",
	"/healthz",
	"/metrics",
]);

export function createPlatformMetricsMiddleware() {
	return createMiddleware(async (context, next) => {
		await next();
		if (
			!(
				(context.req.method === "GET" || context.req.method === "HEAD") &&
				probePaths.has(context.req.path)
			)
		) {
			recordPlatformHttpRequest(context.res.status);
		}
	});
}
