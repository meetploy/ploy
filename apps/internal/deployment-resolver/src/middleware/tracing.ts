import { trace } from "@opentelemetry/api";
import { createMiddleware } from "hono/factory";

import type { ServerTypes } from "@/vars.js";

export const tracingMiddleware = createMiddleware<ServerTypes>(
	async (c, next) => {
		const tracer = trace.getTracer("deployment-resolver");
		const span = tracer.startSpan(`${c.req.method} ${c.req.path}`);

		try {
			await next();
		} finally {
			span.end();
		}
	},
);
