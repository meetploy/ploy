import { logger as honoLogger } from "hono/logger";

import { logger } from "@meetploy/logger";

import type { MiddlewareHandler } from "hono";

export interface HonoRequestLoggerOptions {
	service: string;
}

export function createHonoRequestLogger(
	_options: HonoRequestLoggerOptions,
): MiddlewareHandler {
	// Only enable hono-logger in development
	if (process.env.NODE_ENV === "production") {
		return async (c, next) => await next();
	}

	return honoLogger((message: string) => {
		logger.info(message, undefined);
	});
}
