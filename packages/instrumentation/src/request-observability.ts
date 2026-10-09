import { trace } from "@opentelemetry/api";
import { createMiddleware } from "hono/factory";

import { pool, withQueryTags } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { requestId, REQUEST_ID_HEADER } from "@meetploy/shared";

import { getRouteTemplate } from "./http-route.js";

export interface RequestObservabilityOptions {
	slowRequestThresholdMs?: number;
}

function getPoolAttributes(stage: "start" | "end") {
	return {
		[`db.pool.total_connections.${stage}`]: pool.totalCount,
		[`db.pool.idle_connections.${stage}`]: pool.idleCount,
		[`db.pool.waiting_requests.${stage}`]: pool.waitingCount,
	};
}

export function createRequestObservabilityMiddleware(
	options: RequestObservabilityOptions = {},
) {
	const slowRequestThresholdMs =
		options.slowRequestThresholdMs ??
		Number(process.env.SLOW_REQUEST_THRESHOLD_MS ?? "500");

	return createMiddleware(async (c, next) => {
		const startedAt = performance.now();
		const correlationId = requestId(c.req.header(REQUEST_ID_HEADER));
		c.set("requestId", correlationId);
		const method = c.req.method;
		const route = getRouteTemplate(c);
		const span = trace.getActiveSpan();
		const startPool = {
			total: pool.totalCount,
			idle: pool.idleCount,
			waiting: pool.waitingCount,
		};
		span?.setAttributes(getPoolAttributes("start"));

		let requestError: unknown;
		try {
			await withQueryTags(
				{
					action: method.toLowerCase(),
					...(route ? { route } : {}),
				},
				next,
			);
		} catch (error) {
			requestError = error;
			throw error;
		} finally {
			const durationMs = performance.now() - startedAt;
			const status = requestError ? 500 : c.res.status;
			const endPool = {
				total: pool.totalCount,
				idle: pool.idleCount,
				waiting: pool.waitingCount,
			};

			span?.setAttributes({
				...getPoolAttributes("end"),
				"http.server.application_duration_ms": durationMs,
			});
			c.header(REQUEST_ID_HEADER, correlationId);
			c.header("Server-Timing", `app;dur=${durationMs.toFixed(1)}`);

			if (durationMs >= slowRequestThresholdMs || status >= 500) {
				logger.warn("Slow or failed application request", {
					request_id: correlationId,
					method,
					route: route ?? "unmatched",
					status,
					durationMs: Math.round(durationMs),
					poolTotalStart: startPool.total,
					poolIdleStart: startPool.idle,
					poolWaitingStart: startPool.waiting,
					poolTotalEnd: endPool.total,
					poolIdleEnd: endPool.idle,
					poolWaitingEnd: endPool.waiting,
					traceId: span?.spanContext().traceId,
				});
			}
		}
	});
}
