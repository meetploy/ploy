import { createTracingMiddleware } from "@ploy/instrumentation";

export const tracingMiddleware = createTracingMiddleware({
	serviceName: "ploy-api",
});
