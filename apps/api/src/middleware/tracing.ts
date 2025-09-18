import { createTracingMiddleware } from "@doku/instrumentation";

export const tracingMiddleware = createTracingMiddleware({
	serviceName: "llmgateway-api",
});
