import { createTracingMiddleware } from "@meetploy/instrumentation";

export const tracingMiddleware = createTracingMiddleware({
	serviceName: "ploy-api",
	ignoredPaths: ["/livez", "/readyz"],
});
