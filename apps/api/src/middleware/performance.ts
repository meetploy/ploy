import { trace } from "@opentelemetry/api";
import { createMiddleware } from "hono/factory";

import { pool } from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";

function getPoolAttributes(stage: "start" | "end") {
	return {
		[`db.pool.total_connections.${stage}`]: pool.totalCount,
		[`db.pool.idle_connections.${stage}`]: pool.idleCount,
		[`db.pool.waiting_requests.${stage}`]: pool.waitingCount,
	};
}

export const requestPerformanceMiddleware = createMiddleware<ServerTypes>(
	async (c, next) => {
		const startTime = performance.now();
		const span = trace.getActiveSpan();
		span?.setAttributes(getPoolAttributes("start"));

		try {
			await next();
		} finally {
			const duration = performance.now() - startTime;
			span?.setAttributes({
				...getPoolAttributes("end"),
				"http.server.application_duration_ms": duration,
			});
			c.header("Server-Timing", `app;dur=${duration.toFixed(1)}`);
		}
	},
);
