import { createTracingMiddleware } from "@doku/instrumentation";

export const tracingMiddleware = createTracingMiddleware({
	serviceName: "doku-api",
});
